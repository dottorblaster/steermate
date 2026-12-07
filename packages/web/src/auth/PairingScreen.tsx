import { useState, type FormEvent } from "react";

import { useAuth } from "./authContext.js";
import { BrandMark } from "../components/BrandMark.js";

export function PairingScreen() {
  const { pair, pairing, error } = useAuth();
  const [code, setCode] = useState("");

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (!code.trim() || pairing) {
      return;
    }

    try {
      await pair(code.trim());
    } catch {
      // The provider exposes the safe error text.
    }
  };

  return (
    <main className="pairing">
      <section className="pairing__panel" aria-labelledby="pairing-title">
        <BrandMark />
        <p className="eyebrow">Local access</p>
        <h1 id="pairing-title">Pair this browser</h1>
        <p className="pairing__intro">
          Steermate controls live Pi sessions. Enter a one-time code from the machine running Pi to
          open this browser.
        </p>

        <form className="pairing__form" onSubmit={submit}>
          <label htmlFor="pairing-code">Pairing code</label>
          <div className="pairing__row">
            <input
              id="pairing-code"
              name="pairing-code"
              value={code}
              onChange={(event) => setCode(event.target.value.toUpperCase())}
              placeholder="ABCDE-12345"
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              maxLength={16}
              disabled={pairing}
              aria-describedby={error ? "pairing-error" : undefined}
            />
            <button
              type="submit"
              className="button button--primary"
              disabled={!code.trim() || pairing}
            >
              {pairing ? "Pairing…" : "Pair"}
            </button>
          </div>
          {error ? (
            <p id="pairing-error" className="form-error" role="alert">
              {error}
            </p>
          ) : null}
        </form>

        <details className="pairing__help">
          <summary>Where do I find a code?</summary>
          <p>From a terminal on the machine running the shared Pi session:</p>
          <pre>
            <code>pnpm pair</code>
          </pre>
          <p>
            The code expires quickly and works once. If Steermate is installed from a package, use
            the <code>steermate-pair</code> command instead.
          </p>
          <p>
            A code can only be created after the Steermate daemon is running. In Pi, use{" "}
            <code>/steermate enable</code> and <code>/steermate share</code> first.
          </p>
        </details>

        <p className="pairing__footnote">
          This browser session is held in memory. Restarting the daemon requires pairing again.
        </p>
      </section>
    </main>
  );
}
