import {
  ClerkDegraded,
  ClerkFailed,
  ClerkLoaded,
  ClerkLoading,
  SignIn,
  SignUp,
} from "@clerk/nextjs";
import Link from "next/link";
import React from "react";
import "./adult-auth.css";

const adultApp = "/app";
const signInPath = "/sign-in";
const signUpPath = "/sign-up";

const appearance = {
  variables: {
    colorPrimary: "#52318c",
    colorForeground: "#271b38",
    colorMutedForeground: "#5b4e69",
    borderRadius: "0.875rem",
    fontFamily: 'var(--font-body), "Trebuchet MS", sans-serif',
  },
  elements: {
    rootBox: "adult-auth-clerk",
    cardBox: "adult-auth-clerk-card",
    formButtonPrimary: "adult-auth-clerk-action",
    formFieldInput: "adult-auth-clerk-input",
    socialButtonsBlockButton: "adult-auth-clerk-action",
  },
};

type AuthMode = "sign-in" | "sign-up";

export function AdultAuth({ mode }: { mode: AuthMode }) {
  const signingIn = mode === "sign-in";
  const path = signingIn ? signInPath : signUpPath;
  const configured = Boolean(
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim() && process.env.CLERK_SECRET_KEY?.trim(),
  );
  const loading = (
    <div className="adult-auth-notice">
      <p role="status">{signingIn ? "Loading sign-in…" : "Loading account setup…"}</p>
      <a href={path}>Reload account access</a>
    </div>
  );

  return (
    <main className="adult-auth-page" aria-labelledby="adult-auth-title">
      <header className="adult-auth-header">
        <Link className="adult-auth-brand" href="/" prefetch={false} aria-label="StoryTime home">
          StoryTime
        </Link>
      </header>

      <div className="adult-auth-shell">
        <div className="adult-auth-intro">
          <h1 id="adult-auth-title">
            {signingIn ? "Sign in to your family space" : "Create an adult account"}
          </h1>
          <p>
            {signingIn
              ? "Use your adult account to join trusted family calls and revisit private chapters."
              : "Adults manage family access and help children join story calls."}
          </p>
        </div>

        <div className="adult-auth-panel">
          {configured ? (
            <>
              <ClerkLoading>{loading}</ClerkLoading>
              <ClerkFailed>
                <AuthNotice path={path}>
                  We couldn’t load account access. Check your connection and try again.
                </AuthNotice>
              </ClerkFailed>
              <ClerkLoaded>
                <ClerkDegraded>
                  <AuthNotice path={path}>
                    Account access may be interrupted. If you get stuck, try again.
                  </AuthNotice>
                </ClerkDegraded>
                {signingIn ? (
                  <SignIn
                    appearance={appearance}
                    fallback={loading}
                    routing="path"
                    path={signInPath}
                    signUpUrl={signUpPath}
                    forceRedirectUrl={adultApp}
                    signUpForceRedirectUrl={adultApp}
                  />
                ) : (
                  <SignUp
                    appearance={appearance}
                    fallback={loading}
                    routing="path"
                    path={signUpPath}
                    signInUrl={signInPath}
                    forceRedirectUrl={adultApp}
                    signInForceRedirectUrl={adultApp}
                  />
                )}
              </ClerkLoaded>
            </>
          ) : (
            <AuthNotice path={path}>Account access is unavailable right now.</AuthNotice>
          )}

          {signingIn && configured && (
            <details className="adult-auth-help">
              <summary>Need help signing in?</summary>
              <p>
                If you use a password, enter your account email and choose “Forgot password?” when
                it appears. Follow the verification steps to reset your password. If you use another
                sign-in provider, choose the same one you used to create your account.
              </p>
              <a href={signInPath}>Start sign-in again</a>
            </details>
          )}
        </div>
      </div>
    </main>
  );
}

function AuthNotice({ children, path }: { children: string; path: string }) {
  return (
    <div className="adult-auth-notice">
      <p role="alert">{children}</p>
      <a href={path}>Try again</a>
    </div>
  );
}
