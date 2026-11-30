import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, ApiError, describeApiError } from "../../lib/api";
import { useI18n } from "../../lib/i18n";

const LOGIN_ERRORS = ["invalid_credentials", "password_too_short", "too_many_attempts", "invalid_email", "activation_required", "already_activated", "reset_rejected"];

export function LoginPage() {
  const { t } = useI18n();
  const nav = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [activation, setActivation] = useState("");
  const [name, setName] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [resetEmail, setResetEmail] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [resetPassword, setResetPassword] = useState("");
  const [resetting, setResetting] = useState(false);
  const [resetMessage, setResetMessage] = useState("");

  const ready = !!email.trim() && !!password;
  const submit = async () => {
    if (!ready || loading) return;
    setLoading(true);
    setError("");
    try {
      await api.login(email.trim(), password, name.trim() || undefined, activation.trim() || undefined);
      nav("/projects");
    } catch (e: unknown) {
      setError(e instanceof ApiError && LOGIN_ERRORS.includes(e.code) ? t(`auth.err.${e.code}`) : describeApiError(e, t("common.error")));
    } finally {
      setLoading(false);
    }
  };
  const reset = async () => {
    if (!resetEmail.trim() || !resetToken.trim() || !resetPassword || resetting) return;
    setResetting(true);
    setResetMessage("");
    setError("");
    try {
      await api.resetPassword(resetEmail.trim(), resetToken.trim(), resetPassword);
      setResetMessage(t("auth.resetDone"));
      setResetToken("");
      setResetPassword("");
    } catch (e: unknown) {
      setError(e instanceof ApiError && LOGIN_ERRORS.includes(e.code) ? t(`auth.err.${e.code}`) : describeApiError(e, t("common.error")));
    } finally {
      setResetting(false);
    }
  };

  return (
    <div className="page" style={{ justifyContent: "center", minHeight: "100dvh" }}>
      <div className="welcome-card">
        <div className="welcome-icon">🏷️</div>
        <h1 className="welcome-title">MNotation</h1>
        <p className="welcome-subtitle">
          {t("auth.subtitle")}
        </p>

        <div style={{ textAlign: "left", marginTop: 24 }}>
          <div className="form-group">
            <label htmlFor="login-email">{t("auth.email")}</label>
            <input
              id="login-email"
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={t("auth.emailPlaceholder")}
              onKeyDown={(e) => e.key === "Enter" && submit()}
            />
          </div>
          <div className="form-group">
            <label htmlFor="login-password">{t("auth.password")}</label>
            <input
              id="login-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && submit()}
              aria-describedby="login-password-hint"
            />
            <div id="login-password-hint" className="muted" style={{ marginTop: 4 }}>{t("auth.passwordHint")}</div>
          </div>
          <div className="form-group">
            <label htmlFor="login-activation">{t("auth.activation")}</label>
            <input
              id="login-activation"
              data-testid="login-activation"
              type="text"
              autoComplete="one-time-code"
              value={activation}
              onChange={(e) => setActivation(e.target.value)}
              placeholder={t("auth.activationPlaceholder")}
              aria-describedby="login-activation-hint"
              onKeyDown={(e) => e.key === "Enter" && submit()}
            />
            <div id="login-activation-hint" className="muted" style={{ marginTop: 4 }}>{t("auth.activationHint")}</div>
          </div>
          <div className="form-group">
            <label htmlFor="login-display-name">{t("auth.displayName")}</label>
            <input
              id="login-display-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("auth.displayNamePlaceholder")}
              onKeyDown={(e) => e.key === "Enter" && submit()}
            />
          </div>
        </div>

        {error && <div className="error-box" role="alert" data-testid="login-error" style={{ marginTop: 12 }}>{error}</div>}

        <button
          className="btn primary full-width lg"
          style={{ marginTop: 16 }}
          onClick={submit}
          disabled={!ready || loading}
        >
          {loading ? <span className="spinner" style={{ width: 18, height: 18, borderWidth: 2 }} /> : <>{t("auth.login")} →</>}
        </button>

        <details style={{ marginTop: 16, textAlign: "left" }}>
          <summary>{t("auth.resetTitle")}</summary>
          <p className="muted" style={{ marginTop: 8 }}>{t("auth.resetHint")}</p>
          <div className="form-group">
            <label htmlFor="reset-email">{t("auth.email")}</label>
            <input id="reset-email" data-testid="reset-email" type="email" value={resetEmail} onChange={(e) => setResetEmail(e.target.value)} />
          </div>
          <div className="form-group">
            <label htmlFor="reset-token">{t("auth.activation")}</label>
            <input id="reset-token" data-testid="reset-token" type="text" value={resetToken} onChange={(e) => setResetToken(e.target.value)} />
          </div>
          <div className="form-group">
            <label htmlFor="reset-password">{t("auth.password")}</label>
            <input id="reset-password" data-testid="reset-password" type="password" value={resetPassword} onChange={(e) => setResetPassword(e.target.value)} />
          </div>
          <button type="button" className="btn" data-testid="reset-submit" onClick={reset} disabled={resetting || !resetEmail.trim() || !resetToken.trim() || !resetPassword}>
            {t("auth.resetSubmit")}
          </button>
          {resetMessage && <p data-testid="reset-done">{resetMessage}</p>}
        </details>
      </div>
    </div>
  );
}
