"use client";

import { useEffect, useState, type FormEvent } from "react";

const DEMO_ACCOUNTS = [
  { email: "coordinator@reliefgrid.local", role: "Coordinator", detail: "Approve dispatches and run scenarios" },
  { email: "camp@reliefgrid.local", role: "Camp operator", detail: "Raise requests for CAMP-01" },
  { email: "supplier@reliefgrid.local", role: "Supplier", detail: "Track depot stock and orders" },
  { email: "driver@reliefgrid.local", role: "Driver", detail: "See one assigned route" },
];
const DEMO_PASSWORD = "relief123";

export default function LoginPage() {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [identifier, setIdentifier] = useState("");
  const [signinPassword, setSigninPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [otpStep, setOtpStep] = useState(false);
  const [otpIdentifier, setOtpIdentifier] = useState("");
  const [otpPhone, setOtpPhone] = useState("");
  const [otp, setOtp] = useState("");
  const [otpNotice, setOtpNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void fetch("/api/auth/me", { cache: "no-store" })
      .then(response => { if (response.ok) window.location.replace("/"); })
      .catch(() => {});
  }, []);

  function switchMode(next: "signin" | "signup") {
    setMode(next);
    setError("");
  }

  async function post(path: string, body: Record<string, string>) {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.detail ?? "Request failed. Try again.");
    return data;
  }

  async function signIn(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const body = await post("/api/auth/login", { identifier: identifier.trim(), password: signinPassword });
      if (body.otp_required) {
        setOtpStep(true);
        setOtpIdentifier(body.identifier ?? identifier.trim());
        setOtpPhone(body.phone);
        setOtp("");
        setBusy(false);
        return;
      }
      window.location.assign("/");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Sign in failed");
      setBusy(false);
    }
  }

  async function signUp(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (password !== confirm) {
      setError("Passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      const body = await post("/api/auth/signup", { name: name.trim(), email: email.trim(), phone: phone.trim(), password });
      if (body.otp_required) {
        setOtpStep(true);
        setOtpIdentifier(body.identifier ?? email.trim().toLowerCase());
        setOtpPhone(body.phone);
        setOtp("");
        setBusy(false);
        return;
      }
      window.location.assign("/");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create the account");
      setBusy(false);
    }
  }

  async function resend() {
    setBusy(true);
    setError("");
    setOtpNotice("");
    try {
      const body = await post("/api/auth/login", { identifier: otpIdentifier, password: password || signinPassword });
      if (body.otp_required) {
        setOtpIdentifier(body.identifier ?? otpIdentifier);
        setOtpPhone(body.phone);
        setOtp("");
        setOtpNotice(`New code sent to ${body.phone}.`);
      } else {
        window.location.assign("/");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not send a new code");
    } finally {
      setBusy(false);
    }
  }

  async function verify(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const body = await post("/api/auth/verify-otp", { identifier: otpIdentifier, code: otp.trim() });
      if (body.otp_required) {
        setOtpNotice(`New code sent to ${body.phone}.`);
        setOtp("");
        setBusy(false);
        return;
      }
      window.location.assign("/");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Verification failed");
      setBusy(false);
    }
  }

  return <main className="login-shell">
    <section className="login-card">
      <div className="login-intro">
        <div className="login-brand"><div className="brand-mark"><span>R</span></div><b>relief<span>grid</span></b></div>
        <h1>Coordinate relief.<br /><em>Approve with a name.</em></h1>
        <p>ReliefGrid ties every dispatch to an account, a role and an audit trail. Sign in to open the command center.</p>
        <ul className="login-points">
          <li><i>◆</i><span>Coordinator approval is required for medical and high-risk dispatches.</span></li>
          <li><i>◆</i><span>Camp operators raise requests for their own camp only.</span></li>
          <li><i>◆</i><span>Every login, approval and override is written to the audit log.</span></li>
        </ul>
        <span className="login-badge">DEMO ENVIRONMENT · SIMULATED DATA</span>
      </div>

      <div className="login-panel">
        {otpStep ? <>
          <h2>Verify your phone</h2>
          <p>We sent a 6-digit code to {otpPhone}. Enter it to activate your account.</p>
          <form className="login-form" onSubmit={verify}>
            <label>Verification code<input type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="123456" required value={otp} onChange={e => setOtp(e.target.value)} /></label>
            {error && <div className="login-error" role="alert">{error}</div>}
            <button className="login-submit" disabled={busy}>{busy ? "Verifying…" : "Verify code →"}</button>
          </form>
          <div className="login-otp-links">
            <button type="button" className="login-link" disabled={busy} onClick={() => void resend()}>Resend code</button>
            <button type="button" className="login-link" onClick={() => { setMode("signin"); setIdentifier(otpIdentifier); setOtpStep(false); setOtp(""); setOtpNotice(""); setError(""); }}>← Back to sign in</button>
          </div>
          {otpNotice && <p className="login-hint">{otpNotice}</p>}
        </> : <>
          <div className="login-tabs" role="tablist" aria-label="Account access">
            <button type="button" role="tab" aria-selected={mode === "signin"} className={`login-tab ${mode === "signin" ? "active" : ""}`} onClick={() => switchMode("signin")}>Sign in</button>
            <button type="button" role="tab" aria-selected={mode === "signup"} className={`login-tab ${mode === "signup" ? "active" : ""}`} onClick={() => switchMode("signup")}>Create account</button>
          </div>

          {mode === "signin" ? <>
            <h2>Welcome back</h2>
            <p>Sign in with your email address or phone number.</p>
            <form className="login-form" onSubmit={signIn}>
              <label>Email or phone number<input type="text" autoComplete="username" placeholder="you@example.com or +91 98765 43210" required value={identifier} onChange={e => setIdentifier(e.target.value)} /></label>
              <label>Password<span className="password-wrap"><input type={showPassword ? "text" : "password"} autoComplete="current-password" placeholder="Your password" required value={signinPassword} onChange={e => setSigninPassword(e.target.value)} /><button type="button" className="password-toggle" onClick={() => setShowPassword(!showPassword)} aria-label={showPassword ? "Hide password" : "Show password"}>{showPassword ? "Hide" : "Show"}</button></span></label>
              {error && <div className="login-error" role="alert">{error}</div>}
              <button className="login-submit" disabled={busy}>{busy ? "Signing in…" : "Sign in →"}</button>
            </form>
            <p className="login-hint">New to ReliefGrid? <button type="button" className="login-link" onClick={() => switchMode("signup")}>Create an account</button></p>
          </> : <>
            <h2>Create your account</h2>
            <p>Enter your details. We send a 6-digit OTP to your phone to verify it.</p>
            <form className="login-form" onSubmit={signUp}>
              <label>Full name<input type="text" autoComplete="name" placeholder="Your name" required minLength={2} maxLength={80} value={name} onChange={e => setName(e.target.value)} /></label>
              <label>Email address<input type="email" autoComplete="email" placeholder="you@example.com" required value={email} onChange={e => setEmail(e.target.value)} /></label>
              <label>Phone number<input type="tel" autoComplete="tel" placeholder="+91 98765 43210" required value={phone} onChange={e => setPhone(e.target.value)} /></label>
              <label>Password<input type="password" autoComplete="new-password" placeholder="At least 8 characters" required minLength={8} value={password} onChange={e => setPassword(e.target.value)} /></label>
              <label>Confirm password<input type="password" autoComplete="new-password" placeholder="Type your password again" required minLength={8} value={confirm} onChange={e => setConfirm(e.target.value)} /></label>
              {error && <div className="login-error" role="alert">{error}</div>}
              <button className="login-submit" disabled={busy}>{busy ? "Creating account…" : "Create account →"}</button>
            </form>
            <p className="login-hint">Already have an account? <button type="button" className="login-link" onClick={() => switchMode("signin")}>Sign in</button></p>
          </>}

          <div className="login-demo">
            <span className="login-demo-title">DEMO ACCOUNTS · PASSWORD relief123</span>
            {DEMO_ACCOUNTS.map(account => <button key={account.email} type="button" onClick={() => { setMode("signin"); setIdentifier(account.email); setSigninPassword(DEMO_PASSWORD); setError(""); }}>
              <span><b>{account.role}</b><br /><small>{account.detail}</small></span><span>Use</span>
            </button>)}
            <p className="login-hint">Pick a demo account to fill the sign-in form, then press Sign in.</p>
          </div>
        </>}
      </div>
    </section>
  </main>;
}
