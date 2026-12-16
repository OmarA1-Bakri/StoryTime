import Image from "next/image";
import Link from "next/link";
import "./home.css";

export default function HomePage() {
  return (
    <main className="story-home">
      <header className="home-header home-wrap">
        <Link className="home-brand" href="/" aria-label="StoryTime home">
          <Image src="/storytime/story-mark.svg" alt="" width={44} height={44} unoptimized />
          StoryTime
        </Link>

        <nav className="home-nav" aria-label="Primary navigation">
          <a href="#how-it-works">How it works</a>
          {/* Native anchors keep /child-privacy on an ordinary document navigation, with no
              dependency on hydration or client-side routing completing after the click. */}
          <a href="/child-privacy">Child privacy</a>
        </nav>
      </header>

      <section className="home-hero home-wrap" aria-labelledby="hero-title">
        <div className="home-illustration">
          <Image
            className="home-scene"
            src="/storytime/moon-garden.svg"
            alt="A rabbit astronaut flies over a garden growing on the moon."
            width={800}
            height={640}
            priority
            unoptimized
          />
        </div>

        <div className="home-intro">
          <h1 id="hero-title">
            Make up a <span>story together.</span>
          </h1>
          <p className="home-lede">
            Pick an adventure, take turns with a grown-up you love, and see what happens next.
          </p>
          <div className="home-actions">
            <Link className="home-button" href="/demo">
              Try a story <span aria-hidden="true">↗</span>
            </Link>
            <Link className="home-sign-in" href="/sign-in">
              Adult sign in
            </Link>
          </div>
          <p className="home-demo-note">A sample story. No account, camera or microphone needed.</p>
        </div>
      </section>

      <section className="home-story" id="how-it-works" aria-labelledby="story-title">
        <div className="home-wrap home-story-content">
          <h2 id="story-title">Take turns. See what grows.</h2>
          <p>
            What if flowers grew on the moon? Start with an idea, then pass the story baton so your
            grown-up can add the next part.
          </p>
          <Link className="home-button" href="/demo">
            Try the story demo <span aria-hidden="true">↗</span>
          </Link>
        </div>
      </section>

      <section className="home-trust" id="trust-boundary" aria-labelledby="trust-title">
        <div className="home-wrap home-trust-content">
          <h2 id="trust-title">Grown-ups get the story ready.</h2>
          <div>
            <p>
              Children join with trusted grown-ups and have no accounts of their own. The adult
              lobby is unrecorded. Recording can only begin after guardian consent is verified, both
              adults accept recording, and the nearby grown-up hands over to the child session.
            </p>
            <a className="home-text-link" href="/child-privacy">
              Read how child privacy works
            </a>
          </div>
        </div>
      </section>

      <footer className="home-footer home-wrap">
        <strong>StoryTime</strong>
        <nav aria-label="Footer navigation">
          <Link href="/terms">Terms</Link>
          <Link href="/privacy">Privacy</Link>
          <a href="/child-privacy">Child privacy</a>
          <Link href="/trust">Trust and safety</Link>
          <Link href="/support">Support</Link>
        </nav>
      </footer>
    </main>
  );
}
