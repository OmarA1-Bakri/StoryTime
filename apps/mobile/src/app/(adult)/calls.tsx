import { CallsJourney } from "../../components/calls/CallsJourney";
import { AdultReverificationProvider } from "../../components/profile/AdultReverification";

/**
 * Family calls, including the unrecorded adult lobby. The Clerk-backed reverification prompt is
 * mounted here so lobby verification and handoff each require their own authenticated challenge.
 */
export default function CallsRoute() {
  return (
    <AdultReverificationProvider>
      <CallsJourney />
    </AdultReverificationProvider>
  );
}
