import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { optionalAdultSession } from "./chapterVault";
import { readProfileDeletionStatus } from "./profileDeletion";
import { resolveProfileDeletionAuthority } from "./profileDeletionAuthority";

const membershipLimit = 25;
const candidateLimit = 50;

async function discoverCandidates(ctx: QueryCtx, adultId: Id<"users">) {
  const [active, archived, memberships] = await Promise.all([
    ctx.db
      .query("profiles")
      .withIndex("by_owner_status", (q) => q.eq("ownerUserId", adultId).eq("status", "active"))
      .take(candidateLimit + 1),
    ctx.db
      .query("profiles")
      .withIndex("by_owner_status", (q) => q.eq("ownerUserId", adultId).eq("status", "archived"))
      .take(candidateLimit + 1),
    ctx.db
      .query("familyMembers")
      .withIndex("by_adult_status", (q) => q.eq("adultUserId", adultId).eq("status", "active"))
      .take(membershipLimit + 1),
  ]);

  // Count rows before deduplication so malformed records cannot bypass the read budget.
  let remaining = candidateLimit - active.length - archived.length;
  if (remaining < 0 || memberships.length > membershipLimit) return null;

  const candidates = new Map<Id<"profiles">, Set<Id<"families">>>();
  function add(profileId: Id<"profiles">, familyId: Id<"families">) {
    const families = candidates.get(profileId) ?? new Set<Id<"families">>();
    families.add(familyId);
    candidates.set(profileId, families);
  }

  for (const profile of [...active, ...archived]) {
    if (profile.familyId) add(profile._id, profile.familyId);
  }

  for (const member of memberships) {
    if (member.role !== "guardian") continue;
    const assignments = await ctx.db
      .query("familyProfileAssignments")
      .withIndex("by_member_status", (q) => q.eq("memberId", member._id).eq("status", "active"))
      .take(remaining + 1);
    remaining -= assignments.length;
    if (remaining < 0) return null;

    for (const assignment of assignments) {
      if (assignment.familyId === member.familyId) add(assignment.profileId, member.familyId);
    }
  }
  return candidates;
}

export async function readProfileDeletionOptions(ctx: QueryCtx) {
  const session = await optionalAdultSession(ctx);
  if (!session) return null;
  const adultId = session.adult._id;
  const candidates = await discoverCandidates(ctx, adultId);
  if (!candidates) return null;

  const profiles: Array<{
    profileId: Id<"profiles">;
    familyId: Id<"families">;
    displayName: string;
    role: "owner" | "guardian";
  }> = [];
  const receipts: Array<{
    profileId: Id<"profiles">;
    familyId: Id<"families">;
    status: "quarantined" | "partial";
    updatedAt: number;
  }> = [];

  for (const [profileId, familyIds] of candidates) {
    const profile = await ctx.db.get(profileId);
    if (!profile?.familyId || !familyIds.has(profile.familyId)) continue;
    const { familyId, status } = profile;
    if (status === "active") {
      const authority = await resolveProfileDeletionAuthority(ctx, profileId, "request");
      const { displayName } = profile;
      if (!authority || typeof displayName !== "string" || !displayName.trim()) continue;
      const role = authority.family.ownerUserId === adultId ? "owner" : "guardian";
      profiles.push({ profileId, familyId, displayName, role });
    } else if (status === "archived") {
      const receipt = await readProfileDeletionStatus(ctx, profileId);
      if (receipt)
        receipts.push({
          profileId,
          familyId,
          status: receipt.status,
          updatedAt: receipt.updatedAt,
        });
    }
  }

  return { profiles, receipts };
}
