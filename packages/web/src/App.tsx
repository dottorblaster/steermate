import { formatProtocolVersion, PROTOCOL_VERSION } from "@steermate/protocol/version";

export function App() {
  return (
    <main className="landing">
      <section className="landing__content" aria-labelledby="steermate-title">
        <p className="landing__eyebrow">Self-hosted remote companion</p>
        <h1 id="steermate-title">Steermate</h1>
        <p className="landing__tagline">Your Pi sessions. Any screen. Same agent.</p>
        <p className="landing__description">
          Monitor and steer native Pi coding agent sessions from your phone or desktop without
          interrupting your terminal workflow.
        </p>
        <p className="landing__status">
          Early development · Protocol v{formatProtocolVersion(PROTOCOL_VERSION)}
        </p>
      </section>
    </main>
  );
}
