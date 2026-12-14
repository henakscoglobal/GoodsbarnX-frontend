// ==========================================================================
// GoodsbarnX — auth.js  (merged · Gold Ledger UI + core auth logic)
// Bug-fixed: wrong remembered email, unchecked profile inserts, missing
// profile on email-confirmation flow, double-submit, unhandled rejections,
// malformed phone normalisation.
// ==========================================================================

// ---------- shared storage helpers (used by both layers) ----------
function _lsGet(k) { try { return window.localStorage.getItem(k) || ""; } catch (e) { return ""; } }
function _lsSet(k, v) { try { if (v) window.localStorage.setItem(k, v); else window.localStorage.removeItem(k); } catch (e) { /* blocked */ } }

var _PENDING_SIGNUP_KEY = "gbx.pendingSignup";


// ==========================================================================
// 1. LEGACY SHIMS — old public surface
// ==========================================================================
function selectRole(el) {
  if (!el || !el.dataset || !el.dataset.role) return;
  if (window.setAuthRole) { window.setAuthRole(el.dataset.role); }
  else { try { selectedSignupRole = el.dataset.role; } catch (e) { /* not declared */ } }
}
function showLogin() { if (typeof window.showLoginView === "function") window.showLoginView(); }
function showSignup() { if (typeof window.showSignupView === "function") window.showSignupView(); }
function continueAsGuest() {
  if (window.__gbxAuthUi && typeof window.__gbxAuthUi.close === "function") window.__gbxAuthUi.close();
  else { var s = document.getElementById("auth-shell"); if (s) s.style.display = "none"; }
  var app = document.getElementById("app"); if (app) app.style.display = "block";
}
function toggleLoginPassword() {
  var pw = document.getElementById("login-password"); if (!pw) return;
  pw.type = pw.type === "password" ? "text" : "password";
}


// ==========================================================================
// 2. CORE AUTH — Supabase
// ==========================================================================
function _normalizeNgPhone(raw) {
  var d = String(raw || "").replace(/\D/g, "");
  if (d.length > 10 && d.indexOf("234") === 0) d = d.slice(3);
  if (d.length === 11 && d.charAt(0) === "0") d = d.slice(1);
  return d.length === 10 ? "+234" + d : String(raw || ""); // invalid → keep raw (server will reject)
}

function _currentSignupRole() {
  if (window.__gbxAuthUi && typeof window.__gbxAuthUi.getRole === "function") {
    var r = window.__gbxAuthUi.getRole();
    if (r) return r;
  }
  try { if (typeof selectedSignupRole !== "undefined" && selectedSignupRole) return selectedSignupRole; } catch (e) { /* noop */ }
  return "buyer";
}

async function _ensureProfileFromPending(userId) {
  // Called when a profile row is missing but the user exists — typically
  // email-confirmation flow (profile insert was blocked by RLS at signup).
  var pendingStr = _lsGet(_PENDING_SIGNUP_KEY);
  if (!pendingStr) return null;
  var p;
  try { p = JSON.parse(pendingStr); } catch (e) { _lsSet(_PENDING_SIGNUP_KEY, ""); return null; }
  if (!p || !p.role) { _lsSet(_PENDING_SIGNUP_KEY, ""); return null; }

  var ins = await sb.from("profiles").insert({
    id: userId, full_name: p.name || "", phone: p.phone || "", role: p.role
  });
  if (ins.error) return null;
  if (p.role === "distributor") {
    await sb.from("distributor_profiles").insert({ id: userId, business_name: p.business || p.name || "" });
  } else if (p.role === "buyer") {
    await sb.from("buyer_profiles").insert({ id: userId });
  }
  _lsSet(_PENDING_SIGNUP_KEY, "");
  var re = await sb.from("profiles").select("*").eq("id", userId).maybeSingle();
  return re.data || null;
}

async function loadCurrentUser() {
  const { data: { user } } = await sb.auth.getUser();
  if (!user) { currentUser = null; return; }

  var profRes = await sb.from("profiles").select("*").eq("id", user.id).maybeSingle();
  var profile = profRes.data;

  if (!profile) {
    // Profile missing → email-confirmation flow; try to create from pending data.
    profile = await _ensureProfileFromPending(user.id);
  }

  currentUser = { id: user.id, ...(profile || {}) };
  if (user.email) currentUser.email = user.email;

  if (currentUser.role === "distributor") {
    var dist = await sb.from("distributor_profiles").select("*").eq("id", currentUser.id).maybeSingle();
    if (dist.data) currentUser = { ...currentUser, ...dist.data };
  } else if (currentUser.role === "buyer") {
    var buyer = await sb.from("buyer_profiles").select("*").eq("id", currentUser.id).maybeSingle();
    if (buyer.data) currentUser = { ...currentUser, ...buyer.data };
  }

  var holder = document.getElementById("logout-btn-holder");
  if (holder) holder.innerHTML = '<span class="logout-btn" onclick="handleLogout()">Log out</span>';

  if (currentUser.role === "distributor") {
    var np = document.getElementById("nav-products"); if (np) np.style.display = "flex";
    var ns = document.getElementById("nav-staff"); if (ns) ns.style.display = "flex";
  }
}

async function handleLogout() {
  try { await sb.auth.signOut(); } catch (e) { /* continue regardless */ }
  window.dispatchEvent(new CustomEvent("auth-state-changed", { detail: { user: null } }));
  location.reload();
}

async function handleSignup() {
  var nameEl = document.getElementById("auth-name");
  var phoneEl = document.getElementById("auth-phone");
  var emailEl = document.getElementById("auth-email");
  var pwEl = document.getElementById("auth-password");
  var confirmEl = document.getElementById("auth-password-confirm");
  var err = document.getElementById("auth-error");
  if (err) err.innerText = "";

  if (!nameEl || !phoneEl || !emailEl || !pwEl) {
    if (err) err.innerText = "The sign-up form is incomplete. Please refresh and try again.";
    return;
  }

  var name = nameEl.value.trim();
  var rawPhone = phoneEl.value;
  var email = emailEl.value.trim();
  var password = pwEl.value;
  var confirm = confirmEl ? confirmEl.value : password;

  if (!name || !rawPhone || !email || !password) {
    if (err) err.innerText = "Please fill in every field.";
    return;
  }
  if (password !== confirm) {
    if (err) err.innerText = "Passwords do not match.";
    return;
  }

  var role = _currentSignupRole();
  try { selectedSignupRole = role; } catch (e) { /* noop */ }
  var phone = _normalizeNgPhone(rawPhone);
  var bizEl = document.getElementById("auth-business");
  var business = (bizEl && bizEl.value.trim()) || name;

  var signRes;
  try { signRes = await sb.auth.signUp({ email, password }); }
  catch (ex) {
    if (err) err.innerText = (ex && ex.message) || "Network error. Please try again.";
    return;
  }
  if (signRes.error) { if (err) err.innerText = signRes.error.message; return; }
  if (!signRes.data || !signRes.data.user) {
    if (err) err.innerText = "Could not create your account. Please try again.";
    return;
  }

  const userId = signRes.data.user.id;

  // Email confirmation path: no session yet, profile insert would be blocked by RLS.
  if (!signRes.data.session) {
    _lsSet(_PENDING_SIGNUP_KEY, JSON.stringify({ name: name, phone: phone, role: role, business: business }));
    if (err) err.innerText = "Check your email for a confirmation link, then log in to finish setting up your account.";
    return;
  }

  var profIns = await sb.from("profiles").insert({ id: userId, full_name: name, phone: phone, role: role });
  if (profIns.error) {
    // Auth account exists but profile failed. Store pending data so the profile
    // can be created on first login, and surface a retryable message.
    _lsSet(_PENDING_SIGNUP_KEY, JSON.stringify({ name: name, phone: phone, role: role, business: business }));
    if (err) err.innerText = (profIns.error.message || "Could not complete your profile.") + " Please try logging in — your details are saved.";
    return;
  }

  if (role === "distributor") {
    var dIns = await sb.from("distributor_profiles").insert({ id: userId, business_name: business });
    if (dIns.error) { if (err) err.innerText = dIns.error.message; return; }
  } else if (role === "buyer") {
    var bIns = await sb.from("buyer_profiles").insert({ id: userId });
    if (bIns.error) { if (err) err.innerText = bIns.error.message; return; }
  }

  await loadCurrentUser();

  if (window.__gbxAuthUi && typeof window.__gbxAuthUi.close === "function") window.__gbxAuthUi.close();
  else { var s = document.getElementById("auth-shell"); if (s) s.style.display = "none"; }
  var app = document.getElementById("app"); if (app) app.style.display = "block";

  window.dispatchEvent(new CustomEvent("auth-state-changed", { detail: { user: currentUser, email: email } }));
}

async function handleLogin() {
  var emailEl = document.getElementById("login-email");
  var pwEl = document.getElementById("login-password");
  var err = document.getElementById("login-error");
  if (err) err.innerText = "";

  if (!emailEl || !pwEl) {
    if (err) err.innerText = "The login form is incomplete. Please refresh and try again.";
    return;
  }
  var email = emailEl.value.trim();
  var password = pwEl.value;
  if (!email || !password) { if (err) err.innerText = "Please fill in both fields."; return; }

  var res;
  try { res = await sb.auth.signInWithPassword({ email, password }); }
  catch (ex) {
    if (err) err.innerText = (ex && ex.message) || "Network error. Please try again.";
    return;
  }
  if (res.error) { if (err) err.innerText = res.error.message; return; }

  await loadCurrentUser();

  if (window.__gbxAuthUi && typeof window.__gbxAuthUi.close === "function") window.__gbxAuthUi.close();
  else { var s = document.getElementById("auth-shell"); if (s) s.style.display = "none"; }
  var app = document.getElementById("app"); if (app) app.style.display = "block";

  window.dispatchEvent(new CustomEvent("auth-state-changed", { detail: { user: currentUser, email: email } }));
}


// ==========================================================================
// 3. GOLD LEDGER UI
// ==========================================================================
(function () {
  "use strict";

  var shell = document.getElementById("auth-shell");
  if (!shell || window.__gbxAuthUi) return;

  // ------------------------------------------------------------------ CSS
  var CSS = [
"/* GoodsbarnX auth-ui rev.1 */",
":root{--au-ink:#06100d;--au-ink2:#0b1a16;--au-panel:rgba(255,255,255,.045);--au-panel2:rgba(255,255,255,.07);",
"--au-line:rgba(226,203,140,.16);--au-line2:rgba(226,203,140,.34);--au-ivory:#f7f2e7;--au-muted:#9fb3ab;",
"--au-gold:#d8b35a;--au-gold-hi:#f2d98f;--au-gold-lo:#b38b36;--au-em:#10b981;--au-em-deep:#047857;--au-danger:#f87171;",
"--au-serif:'Fraunces',Georgia,'Times New Roman',serif;--au-sans:'Plus Jakarta Sans',system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;--au-mono:'DM Mono',ui-monospace,monospace}",

"body.auth-active{background:var(--au-ink);color:var(--au-ivory);font-family:var(--au-sans);margin:0;padding:0;max-width:none;width:auto;height:auto;",
"min-height:100vh;min-height:100dvh;display:block;overflow-x:hidden;overflow-y:auto;-webkit-font-smoothing:antialiased;-webkit-tap-highlight-color:transparent}",
"body.auth-active::before{content:'';position:fixed;inset:0;pointer-events:none;z-index:0;",
"background:radial-gradient(900px 600px at 8% -10%,rgba(16,185,129,.20),transparent 60%),radial-gradient(700px 520px at 100% 105%,rgba(216,179,90,.13),transparent 60%),linear-gradient(180deg,#06100d,#08140f 60%,#050d0a)}",
"body.auth-booting #auth-shell{visibility:hidden}",

"#auth-shell{position:relative;z-index:1;display:flex;flex-direction:column;overflow-x:hidden;overflow-x:clip;min-height:100vh;min-height:100dvh;font-family:var(--au-sans);color:var(--au-ivory)}",
"#auth-shell *,#auth-shell *::before,#auth-shell *::after{box-sizing:border-box}",
"#auth-shell [hidden]{display:none!important}",
"#auth-shell button{font-family:inherit}",
"#auth-shell :focus-visible{outline:2px solid var(--au-gold);outline-offset:2px}",
"#auth-shell::before{content:'';position:fixed;inset:0;pointer-events:none;z-index:0;opacity:.07;mix-blend-mode:overlay;",
"background-image:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E\")}",

"#auth-shell .city-ticker{position:relative;z-index:2;font-family:var(--au-mono);font-size:.68rem;letter-spacing:.16em;text-transform:uppercase;color:var(--au-gold);opacity:.85;",
"white-space:nowrap;overflow:hidden;overflow:clip;width:100%;max-width:100%;padding:.55rem 0;border-bottom:1px solid var(--au-line);background:rgba(6,16,13,.6);backdrop-filter:blur(6px)}",
"#auth-shell .city-ticker-content{display:inline-block;animation:au-tick 42s linear infinite}",
"@keyframes au-tick{to{transform:translateX(-50%)}}",

"#auth-shell .au-body{position:relative;z-index:1;flex:1;display:flex;min-height:0}",

"#auth-shell .auth-hero{display:none;position:relative;flex:1.08;overflow:hidden;padding:2.4rem 3.5rem 2.2rem;flex-direction:column;justify-content:space-between;",
"border-right:1px solid var(--au-line);background:linear-gradient(160deg,rgba(11,26,22,.92),rgba(6,16,13,.96))}",
"#auth-shell .au-orb{position:absolute;width:640px;height:640px;left:-180px;top:-200px;border-radius:50%;pointer-events:none;",
"background:radial-gradient(circle,rgba(16,185,129,.28),transparent 65%);animation:au-float 14s ease-in-out infinite alternate}",
"#auth-shell .auth-graphic{position:absolute;inset:0;pointer-events:none;opacity:.5;background-image:radial-gradient(circle at center,rgba(216,179,90,.55) 1px,transparent 1.4px);background-size:34px 34px;",
"-webkit-mask-image:radial-gradient(ellipse at 70% 55%,#000 5%,transparent 62%);mask-image:radial-gradient(ellipse at 70% 55%,#000 5%,transparent 62%)}",
"@keyframes au-float{to{transform:translate(60px,40px)}}",
"@media(min-width:1024px){#auth-shell .auth-hero{display:flex}#auth-shell .au-top .au-brand{display:none}}",

"#auth-shell .au-brand{display:inline-flex;align-items:center;gap:.6rem;font-family:var(--au-serif);font-weight:600;font-size:1.45rem;letter-spacing:-.02em;color:var(--au-ivory);position:relative;z-index:2}",
"#auth-shell .au-brand .au-x{color:var(--au-gold);font-style:italic}",
"#auth-shell .au-mark{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;color:#1b1406;font-family:var(--au-serif);font-weight:700;font-size:1.1rem;",
"background:linear-gradient(145deg,var(--au-gold-hi),var(--au-gold) 55%,var(--au-gold-lo));box-shadow:0 6px 20px rgba(216,179,90,.28),inset 0 1px 0 rgba(255,255,255,.5)}",

"#auth-shell .au-hero-mid{position:relative;z-index:2;max-width:560px}",
"#auth-shell .au-eyebrow{font-family:var(--au-mono);font-size:.7rem;letter-spacing:.2em;text-transform:uppercase;color:var(--au-gold);margin:0 0 1rem}",
"#auth-shell .au-display{font-family:var(--au-serif);font-weight:500;font-size:clamp(2.4rem,4.2vw,3.6rem);line-height:1.06;letter-spacing:-.025em;margin:0 0 1.1rem;color:var(--au-ivory)}",
"#auth-shell .au-display em{font-style:italic;color:var(--au-gold-hi)}",
"#auth-shell .au-lede{color:var(--au-muted);font-size:1.02rem;line-height:1.55;margin:0 0 1.6rem;max-width:34rem}",

"#auth-shell .au-sample{position:relative;border:1px solid var(--au-line2);border-radius:20px;padding:1.15rem 1.2rem 1.2rem;background:linear-gradient(180deg,rgba(255,255,255,.07),rgba(255,255,255,.025));",
"box-shadow:0 30px 60px -20px rgba(0,0,0,.6),inset 0 1px 0 rgba(255,255,255,.08);backdrop-filter:blur(8px);max-width:460px}",
"#auth-shell .au-sample-tag{position:absolute;top:-.7rem;left:1.1rem;font-family:var(--au-mono);font-size:.62rem;letter-spacing:.16em;text-transform:uppercase;background:var(--au-ink);color:var(--au-gold);border:1px solid var(--au-line2);border-radius:99px;padding:.2rem .6rem}",
"#auth-shell .au-pair{display:flex;align-items:center;gap:.7rem;margin-bottom:1rem}",
"#auth-shell .au-av{width:38px;height:38px;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:.8rem;color:#06100d;background:linear-gradient(145deg,#6ee7b7,#10b981)}",
"#auth-shell .au-av.d{background:linear-gradient(145deg,var(--au-gold-hi),var(--au-gold-lo))}",
"#auth-shell .au-link{flex:1;height:1px;background:linear-gradient(90deg,var(--au-em),var(--au-gold));position:relative}",
"#auth-shell .au-link::after{content:'';position:absolute;left:50%;top:50%;width:7px;height:7px;border-radius:50%;background:var(--au-gold);transform:translate(-50%,-50%);box-shadow:0 0 0 4px rgba(216,179,90,.18)}",
"#auth-shell .au-pair small{display:block;color:var(--au-muted);font-size:.7rem}",
"#auth-shell .au-pair b{font-size:.86rem;font-weight:600}",
"#auth-shell .au-row{display:flex;justify-content:space-between;align-items:baseline;gap:1rem;padding:.7rem 0;border-top:1px solid var(--au-line);font-size:.86rem;color:var(--au-muted)}",
"#auth-shell .au-row strong{color:var(--au-ivory);font-weight:600}",
"#auth-shell .au-price{font-family:var(--au-mono);font-size:1rem;color:var(--au-gold-hi)}",
"#auth-shell .au-price s{color:var(--au-muted);font-size:.8rem;margin-right:.5rem}",
"#auth-shell .au-chip{display:inline-flex;align-items:center;gap:.35rem;font-size:.7rem;font-weight:600;color:#6ee7b7;background:rgba(16,185,129,.12);border:1px solid rgba(16,185,129,.3);border-radius:99px;padding:.22rem .6rem}",

"#auth-shell .au-proof{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:.55rem 1.4rem;position:relative;z-index:2}",
"#auth-shell .au-proof li{display:flex;align-items:center;gap:.5rem;font-size:.82rem;color:var(--au-muted)}",
"#auth-shell .au-proof svg{flex:none;color:var(--au-gold)}",

"#auth-shell .auth-main{flex:1;min-width:0;display:flex;padding:1.25rem 1.25rem calc(1.5rem + env(safe-area-inset-bottom));position:relative}",
"@media(min-width:640px){#auth-shell .auth-main{padding:2rem}}",
"@media(min-width:1024px){#auth-shell .auth-main{padding:3rem 4rem;flex:.92}}",
"#auth-shell .auth-card{width:100%;max-width:460px;margin:0 auto;display:flex;flex-direction:column}",
"@media(min-width:640px){#auth-shell .auth-card{margin:auto}}",

"#auth-shell .au-top{display:flex;align-items:center;justify-content:space-between;margin-bottom:1.5rem}",
"#auth-shell .au-top .au-brand{font-size:1.25rem}",
"#auth-shell .au-top .au-mark{width:30px;height:30px;font-size:.95rem;border-radius:9px}",
"#auth-shell .au-switch{background:var(--au-panel);border:1px solid var(--au-line);color:var(--au-ivory);border-radius:99px;padding:.55rem 1rem;min-height:40px;font-size:.82rem;font-weight:600;cursor:pointer;transition:border-color .2s,background .2s}",
"#auth-shell .au-switch:hover{border-color:var(--au-gold);background:var(--au-panel2)}",
"@media(min-width:1024px){#auth-shell .au-top{justify-content:flex-end}}",

"#auth-shell .auth-header h1{font-family:var(--au-serif);font-weight:500;font-size:clamp(1.85rem,7.4vw,2.35rem);line-height:1.1;letter-spacing:-.025em;margin:0 0 .6rem;color:var(--au-ivory)}",
"#auth-shell .auth-header h1 em{font-style:italic;color:var(--au-gold-hi)}",
"#auth-shell .au-sub{color:var(--au-muted);margin:0 0 1.5rem;font-size:.96rem;line-height:1.55}",
"#auth-shell .auth-header .au-eyebrow{margin-bottom:.7rem}",

"#auth-shell .au-steps{display:flex;align-items:center;gap:.8rem;margin:0 0 1.35rem}",
"#auth-shell .au-steps-bar{flex:1;height:3px;border-radius:3px;background:var(--au-line);overflow:hidden}",
"#auth-shell .au-steps-bar i{display:block;height:100%;width:50%;border-radius:3px;background:linear-gradient(90deg,var(--au-gold-lo),var(--au-gold-hi));transition:width .45s cubic-bezier(.2,.8,.2,1)}",
"#auth-shell .au-steps span{font-family:var(--au-mono);font-size:.68rem;letter-spacing:.1em;text-transform:uppercase;color:var(--au-muted);white-space:nowrap}",
"#auth-shell .au-pane{animation:au-pane .38s cubic-bezier(.2,.8,.2,1) both}",
"@keyframes au-pane{from{opacity:0;transform:translateX(14px)}to{opacity:1;transform:none}}",
"#auth-shell [data-au-view]{animation:au-pane .4s cubic-bezier(.2,.8,.2,1) both}",

"#auth-shell .role-switcher{position:relative;display:grid;grid-template-columns:repeat(3,1fr);gap:0;padding:4px;margin-bottom:1rem;border-radius:16px;background:var(--au-panel);border:1px solid var(--au-line)}",
"#auth-shell .role-slider{position:absolute;top:4px;bottom:4px;left:4px;width:calc((100% - 8px)/3);border-radius:12px;z-index:1;transition:transform .38s cubic-bezier(.3,1.1,.4,1);",
"background:linear-gradient(180deg,rgba(216,179,90,.2),rgba(216,179,90,.08));border:1px solid var(--au-gold);box-shadow:0 8px 24px -8px rgba(216,179,90,.45)}",
"#auth-shell .role-btn{position:relative;z-index:2;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:.3rem;min-height:64px;padding:.55rem .25rem;background:none;border:0;border-radius:12px;color:var(--au-muted);font-size:.8rem;font-weight:600;cursor:pointer;transition:color .25s}",
"#auth-shell .role-btn svg{opacity:.85}",
"#auth-shell .role-btn.active{color:var(--au-gold-hi)}",
"#auth-shell .role-btn:not(.active):hover{color:var(--au-ivory)}",

"#auth-shell .au-benefit{border:1px solid var(--au-line);border-radius:14px;padding:.95rem 1.05rem;margin-bottom:1.35rem;background:linear-gradient(180deg,rgba(255,255,255,.04),rgba(255,255,255,.015))}",
"#auth-shell .au-benefit-title{margin:0 0 .55rem;font-size:.9rem;font-weight:700;color:var(--au-ivory)}",
"#auth-shell .au-benefit ul{list-style:none;margin:0;padding:0;display:grid;gap:.45rem}",
"#auth-shell .au-benefit li{display:flex;gap:.55rem;font-size:.85rem;line-height:1.4;color:var(--au-muted)}",
"#auth-shell .au-benefit li svg{flex:none;margin-top:.12rem;color:var(--au-em)}",
"#auth-shell .au-benefit.swap{animation:au-pane .35s cubic-bezier(.2,.8,.2,1) both}",

"#auth-shell .form-group{position:relative;margin-bottom:1rem}",
"#auth-shell .role-fields{display:none}",
"#auth-shell .role-fields.active{display:block;animation:au-pane .35s cubic-bezier(.2,.8,.2,1) both}",
"#auth-shell .input-wrapper{position:relative;display:flex;align-items:center;min-height:58px;background:var(--au-panel);border:1px solid var(--au-line);border-radius:14px;transition:border-color .2s,box-shadow .2s,background .2s}",
"#auth-shell .input-wrapper:hover{background:var(--au-panel2)}",
"#auth-shell .input-wrapper:focus-within{border-color:var(--au-gold);box-shadow:0 0 0 4px rgba(216,179,90,.14);background:var(--au-panel2)}",
"#auth-shell .input-wrapper.error{border-color:var(--au-danger);box-shadow:0 0 0 4px rgba(248,113,113,.10)}",
"#auth-shell .input-wrapper.success{border-color:rgba(16,185,129,.55)}",
"#auth-shell .input-wrapper input{width:100%;min-width:0;margin:0;border:0;outline:0;background:transparent;color:var(--au-ivory);font-family:var(--au-sans);font-size:1rem;",
"padding:1.5rem 2.9rem .5rem 1rem;border-radius:14px;box-shadow:none;-webkit-appearance:none;appearance:none}",
"#auth-shell .input-wrapper input:-webkit-autofill{-webkit-box-shadow:0 0 0 1000px #0e201b inset;-webkit-text-fill-color:var(--au-ivory);caret-color:var(--au-ivory)}",
"#auth-shell .input-wrapper label{position:absolute;left:1rem;top:50%;transform:translateY(-50%);max-width:calc(100% - 3.4rem);margin:0;pointer-events:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;",
"color:var(--au-muted);font-size:.98rem;transition:all .18s ease}",
"#auth-shell .input-wrapper input:focus~label,#auth-shell .input-wrapper input:not(:placeholder-shown)~label,#auth-shell .input-wrapper input:-webkit-autofill~label,#auth-shell .input-wrapper.has-prefix label{",
"top:.62rem;transform:none;font-size:.66rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase}",
"#auth-shell .input-wrapper input:focus~label{color:var(--au-gold)}",
"#auth-shell .input-prefix{align-self:stretch;display:flex;align-items:flex-end;gap:.45rem;padding:0 .7rem .62rem 1rem;margin-right:.7rem;border-right:1px solid var(--au-line);color:var(--au-ivory);font-size:.95rem;line-height:1.3;white-space:nowrap}",
"#auth-shell .input-prefix svg{border-radius:2px;margin-bottom:.22rem;box-shadow:0 0 0 1px rgba(255,255,255,.15)}",
"#auth-shell .input-wrapper.has-prefix input{padding-left:0}",
"#auth-shell .input-wrapper.has-prefix input::placeholder{color:rgba(159,179,171,.45)}",
"#auth-shell .val-icon{position:absolute;right:1rem;opacity:0;transition:opacity .2s;pointer-events:none;display:flex}",
"#auth-shell .input-wrapper.success .val-icon.success{opacity:1}",
"#auth-shell .toggle-pw{position:absolute;right:0;top:0;bottom:0;min-width:48px;padding:0 1rem;display:flex;align-items:center;justify-content:center;background:none;border:0;color:var(--au-muted);cursor:pointer;border-radius:0 14px 14px 0}",
"#auth-shell .toggle-pw:hover{color:var(--au-ivory)}",
"#auth-shell .field-msg{margin:.4rem .2rem 0;min-height:0;font-size:.78rem;color:var(--au-danger);line-height:1.35}",
"#auth-shell .field-msg:empty{display:none}",

"#auth-shell .strength-meter{height:4px;margin-top:.55rem;border-radius:3px;background:var(--au-line);overflow:hidden}",
"#auth-shell .strength-bar{height:100%;width:0;border-radius:3px;background:var(--au-danger);transition:width .3s,background .3s}",
"#auth-shell .au-strength-row{display:flex;justify-content:space-between;font-size:.74rem;color:var(--au-muted);margin-top:.4rem}",

"#auth-shell .au-summary{display:flex;align-items:center;justify-content:space-between;gap:.8rem;margin:0 0 1.2rem;padding:.7rem .9rem;border:1px solid var(--au-line);border-radius:12px;background:var(--au-panel);font-size:.84rem;color:var(--au-muted)}",
"#auth-shell .au-summary b{color:var(--au-ivory);font-weight:600}",
"#auth-shell .au-linkbtn{background:none;border:0;padding:.25rem .1rem;color:var(--au-gold-hi);font-weight:600;font-size:.84rem;cursor:pointer;text-decoration:underline;text-underline-offset:3px;min-height:32px}",
"#auth-shell .au-linkbtn:hover{color:var(--au-ivory)}",

"#auth-shell .btn-primary{position:relative;width:100%;min-height:58px;margin-top:.6rem;padding:1rem 1.2rem;border:0;border-radius:16px;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:.6rem;",
"font-size:1.02rem;font-weight:800;letter-spacing:.005em;color:#1b1406;background:linear-gradient(180deg,var(--au-gold-hi),var(--au-gold) 55%,var(--au-gold-lo));",
"box-shadow:0 14px 34px -10px rgba(216,179,90,.55),inset 0 1px 0 rgba(255,255,255,.55),inset 0 -2px 0 rgba(0,0,0,.12);transition:transform .15s,box-shadow .25s,filter .2s;overflow:hidden}",
"#auth-shell .btn-primary::before{content:'';position:absolute;top:0;bottom:0;width:60%;left:-80%;background:linear-gradient(100deg,transparent,rgba(255,255,255,.45),transparent);transform:skewX(-18deg);transition:left .7s}",
"#auth-shell .btn-primary:hover:not(:disabled)::before{left:130%}",
"#auth-shell .btn-primary:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 18px 40px -10px rgba(216,179,90,.7),inset 0 1px 0 rgba(255,255,255,.55),inset 0 -2px 0 rgba(0,0,0,.12)}",
"#auth-shell .btn-primary:active:not(:disabled){transform:translateY(1px) scale(.995)}",
"#auth-shell .btn-primary:disabled{cursor:progress;filter:saturate(.7) brightness(.92)}",
"#auth-shell .btn-primary:disabled::after{content:'';width:16px;height:16px;border-radius:50%;border:2px solid rgba(27,20,6,.3);border-top-color:#1b1406;animation:au-spin .7s linear infinite}",
"@keyframes au-spin{to{transform:rotate(360deg)}}",
"#auth-shell .au-reassure{display:flex;align-items:center;justify-content:center;gap:.45rem;margin:.9rem 0 0;font-size:.78rem;color:var(--au-muted);text-align:center}",
"#auth-shell .au-reassure svg{color:var(--au-gold);flex:none}",

"#auth-shell .au-or{display:flex;align-items:center;gap:1rem;margin:1.4rem 0 1.1rem;color:var(--au-muted);font-size:.72rem;letter-spacing:.14em;text-transform:uppercase}",
"#auth-shell .au-or::before,#auth-shell .au-or::after{content:'';flex:1;height:1px;background:var(--au-line)}",
"#auth-shell .btn-ghost{width:100%;min-height:54px;display:flex;align-items:center;justify-content:center;gap:.6rem;padding:.9rem 1rem;border-radius:16px;background:transparent;border:1px solid var(--au-line2);color:var(--au-ivory);font-size:.95rem;font-weight:600;cursor:pointer;transition:background .2s,border-color .2s}",
"#auth-shell .btn-ghost:hover{background:var(--au-panel2);border-color:var(--au-gold)}",
"#auth-shell .btn-ghost small{display:block;font-weight:500;color:var(--au-muted);font-size:.72rem;margin-top:.1rem}",
"#auth-shell .btn-ghost span.au-gt{text-align:left;line-height:1.2}",
"#auth-shell .btn-ghost svg{color:var(--au-gold);flex:none}",
"#auth-shell .au-forgot-row{display:flex;justify-content:flex-end;margin:.1rem 0 .2rem}",
"#auth-shell .au-dup{margin-top:.7rem}",

"#auth-shell .auth-footer{margin-top:1.6rem;text-align:center;font-size:.88rem;color:var(--au-muted)}",
"#auth-shell .auth-footer .au-linkbtn{font-size:.88rem}",

"#auth-shell .btn-social{flex:1;min-height:50px;display:flex;align-items:center;justify-content:center;gap:.5rem;background:var(--au-panel);border:1px solid var(--au-line);border-radius:14px;color:var(--au-ivory);font-weight:600;cursor:pointer}",
"#auth-shell .social-btns{display:flex;gap:.8rem}",

"#auth-shell .auth-error-toast{display:none;margin-top:.9rem;padding:.7rem .9rem;border-radius:12px;font-size:.85rem;line-height:1.4;text-align:center;color:#fecaca;background:rgba(248,113,113,.1);border:1px solid rgba(248,113,113,.32)}",
"#auth-shell .auth-error-toast:not(:empty){display:block;animation:au-shake .38s cubic-bezier(.36,.07,.19,.97) both}",
"#auth-shell .auth-notice{display:none;margin-bottom:1.1rem;padding:.7rem .9rem;border-radius:12px;font-size:.85rem;line-height:1.4;text-align:center;color:#a7f3d0;background:rgba(16,185,129,.1);border:1px solid rgba(16,185,129,.32)}",
"#auth-shell .auth-notice:not(:empty){display:block}",
"@keyframes au-shake{10%,90%{transform:translateX(-1px)}20%,80%{transform:translateX(2px)}30%,50%,70%{transform:translateX(-4px)}40%,60%{transform:translateX(4px)}}",

"#auth-shell .au-proof-mobile{margin-top:1.6rem;justify-content:center}",
"@media(min-width:1024px){#auth-shell .au-proof-mobile{display:none}}",

"#auth-shell .au-rise{opacity:0;animation:au-rise .7s cubic-bezier(.2,.8,.2,1) forwards}",
"@keyframes au-rise{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}",

"@media(max-width:380px){#auth-shell .role-btn{font-size:.74rem}#auth-shell .au-steps span{font-size:.62rem}}",
"@media(prefers-reduced-motion:reduce){#auth-shell *,#auth-shell *::before,#auth-shell *::after{animation:none!important;transition-duration:.01ms!important}#auth-shell .au-rise{opacity:1}}"
  ].join("\n");

  // ---------------------------------------------------------------- icons
  function ico(p, s) {
    return '<svg width="' + (s || 18) + '" height="' + (s || 18) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + '</svg>';
  }
  var I = {
    bag:   '<path d="M6 7h12l1 13H5L6 7z"/><path d="M9 7a3 3 0 0 1 6 0"/>',
    store: '<path d="M3 21V9l9-5 9 5v12"/><path d="M7 21v-7h10v7"/><path d="M7 17h10"/>',
    users: '<circle cx="7.5" cy="8" r="3"/><circle cx="16.5" cy="8" r="3"/><path d="M2 20c0-3 2.4-5 5.5-5s5.5 2 5.5 5"/><path d="M11 20c0-3 2.4-5 5.5-5s5.5 2 5.5 5"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    shield:'<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z"/><path d="M9 12l2 2 4-4"/>',
    tag:   '<path d="M3 12V4h8l10 10-8 8L3 12z"/><circle cx="7.5" cy="8.5" r="1.2"/>',
    clip:  '<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4h6v3H9z"/><path d="M9 14l2 2 4-4"/>',
    eye:   '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>',
    eyeoff:'<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>',
    lock:  '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    compass:'<circle cx="12" cy="12" r="9"/><path d="M15.5 8.5l-2 5-5 2 2-5 5-2z"/>'
  };
  var FLAG = '<svg width="20" height="14" viewBox="0 0 20 14" aria-hidden="true"><rect width="20" height="14" fill="#fff"/><rect width="7" height="14" fill="#008751"/><rect x="13" width="7" height="14" fill="#008751"/></svg>';
  var CHECK_OK = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#34d399" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

  // ------------------------------------------------------------- copy
  var ROLE_COPY = {
    buyer: {
      label: "Buyer",
      title: "Stock up from people who know your business",
      bullets: [
        "Order from distributors you have a real relationship with",
        "See your own negotiated price, not just the shelf price",
        "Follow every order from submitted to fulfilled"
      ]
    },
    distributor: {
      label: "Distributor",
      title: "Put your catalogue in front of buyers who reorder",
      bullets: [
        "List products with MOQ, stock and trade terms",
        "Connect your buyers by phone and set their prices",
        "Receive and acknowledge orders in one place"
      ]
    },
    agent: {
      label: "Agent",
      title: "Bring your buyers and distributors onto one network",
      bullets: [
        "Attach to the distributors you represent",
        "Refer buyers, always with their consent",
        "Free to start, nothing to install"
      ]
    }
  };

  function field(id, type, label, extra) {
    extra = extra || {};
    return '<div class="form-group">' +
      '<div class="input-wrapper' + (extra.prefix ? ' has-prefix' : '') + '">' +
      (extra.prefix ? '<div class="input-prefix">' + FLAG + '<span>+234</span></div>' : '') +
      '<input type="' + type + '" id="' + id + '"' + (extra.name ? ' name="' + extra.name + '"' : '') +
      ' placeholder="' + (extra.placeholder || ' ') + '"' +
      (extra.ac ? ' autocomplete="' + extra.ac + '"' : '') +
      (extra.mode ? ' inputmode="' + extra.mode + '"' : '') +
      (extra.maxlength ? ' maxlength="' + extra.maxlength + '"' : '') +
      ' autocapitalize="' + (extra.cap || 'none') + '" spellcheck="false" />' +
      '<label for="' + id + '">' + label + '</label>' +
      (extra.pw
        ? '<button type="button" class="toggle-pw" data-au="toggle-pw" data-target="' + id + '" aria-label="Show password" aria-pressed="false">' + ico(I.eye) + '</button>'
        : (extra.noicon ? '' : '<div class="val-icon success">' + CHECK_OK + '</div>')) +
      '</div>' +
      '<p class="field-msg" id="msg-' + id + '" aria-live="polite"></p>' +
      '</div>';
  }

  function proofList(cls) {
    return '<ul class="au-proof ' + (cls || '') + '">' +
      '<li>' + ico(I.shield, 16) + 'Verified distributors</li>' +
      '<li>' + ico(I.tag, 16) + 'Your own negotiated prices</li>' +
      '<li>' + ico(I.clip, 16) + 'Orders tracked end to end</li>' +
      '</ul>';
  }

  var TEMPLATE =
    '<div class="city-ticker" aria-hidden="true"><div class="city-ticker-content">' +
      'Serving Onitsha • Nnewi • Awka • Asaba • Enugu • Owerri • Abakiliki • Agbor • Warri • Aba • ' +
      'Serving Onitsha • Nnewi • Awka • Asaba • Enugu • Owerri • Abakiliki • Agbor • Warri • Aba • ' +
    '</div></div>' +

    '<div class="au-body">' +

    '<div class="auth-hero">' +
      '<div class="au-orb"></div><div class="auth-graphic"></div>' +
      '<div class="au-brand au-rise" style="animation-delay:.05s"><span class="au-mark">G</span><span>Goodsbarn<span class="au-x">X</span></span></div>' +
      '<div class="au-hero-mid">' +
        '<p class="au-eyebrow au-rise" style="animation-delay:.12s">Stock meets buyer</p>' +
        '<h2 class="au-display au-rise" style="animation-delay:.2s">Your distributors.<br>Your prices.<br><em>One network.</em></h2>' +
        '<p class="au-lede au-rise" style="animation-delay:.3s">Verified distributors and buyers across the South-East and South-South, trading on terms they have agreed, with every order on record.</p>' +
        '<div class="au-sample au-rise" style="animation-delay:.42s" role="img" aria-label="Illustrative example of a relationship price between a buyer and a distributor">' +
          '<span class="au-sample-tag">Illustrative example</span>' +
          '<div class="au-pair">' +
            '<span class="au-av">AP</span><div><b>Adaeze Provisions</b><small>Buyer · Onitsha</small></div>' +
            '<span class="au-link"></span>' +
            '<div style="text-align:right"><b>Nnewi Foods Ltd</b><small>Distributor · Nnewi</small></div><span class="au-av d">NF</span>' +
          '</div>' +
          '<div class="au-row"><span>Evaporated milk 400g · 24 cartons</span><span class="au-price"><s>₦1,000</s>₦920</span></div>' +
          '<div class="au-row"><span>Your relationship price</span><span class="au-chip">' + ico(I.check, 12) + 'Active relationship</span></div>' +
        '</div>' +
      '</div>' +
      proofList('au-rise') +
    '</div>' +

    '<div class="auth-main"><div class="auth-card">' +

      '<div class="au-top"><div class="au-brand"><span class="au-mark">G</span><span>Goodsbarn<span class="au-x">X</span></span></div>' +
      '<button type="button" class="au-switch" id="au-top-switch" data-au="top-switch">Log in</button></div>' +

      '<div id="signup-view" data-au-view="signup">' +
        '<div class="auth-header">' +
          '<p class="au-eyebrow" id="au-eyebrow">Create your trade profile</p>' +
          '<h1 id="au-h1">Trade with people <em>you trust.</em></h1>' +
          '<p class="au-sub" id="au-sub">Verified distributors and buyers across the South-East. Your prices, your terms, one place.</p>' +
        '</div>' +
        '<div class="au-steps" role="status"><div class="au-steps-bar"><i id="au-steps-fill"></i></div><span id="au-steps-label">Step 1 of 2 · About you</span></div>' +

        '<form id="signup-form" novalidate autocomplete="on">' +
          '<div class="au-pane" data-pane="1">' +
            '<div class="role-switcher" role="radiogroup" aria-label="I am joining as">' +
              '<div class="role-slider" id="role-slider"></div>' +
              '<button type="button" class="role-btn active" role="radio" aria-checked="true" data-au="role" data-role="buyer">' + ico(I.bag, 22) + '<span>Buyer</span></button>' +
              '<button type="button" class="role-btn" role="radio" aria-checked="false" data-au="role" data-role="distributor">' + ico(I.store, 22) + '<span>Distributor</span></button>' +
              '<button type="button" class="role-btn" role="radio" aria-checked="false" data-au="role" data-role="agent">' + ico(I.users, 22) + '<span>Agent</span></button>' +
            '</div>' +
            '<div class="au-benefit" id="au-benefit" aria-live="polite"></div>' +

            field("auth-name", "text", "Full name", { name: "name", ac: "name", cap: "words" }) +
            field("auth-phone", "tel", "Phone number", { name: "phone", ac: "tel-national", mode: "tel", prefix: true, placeholder: "803 123 4567", maxlength: 24 }) +

            '<div id="role-fields-distributor" class="role-fields">' +
              field("auth-business", "text", "Business name", { ac: "organization", cap: "words", noicon: true }) +
              field("auth-cac", "text", "CAC registration number (optional)", { noicon: true, cap: "characters" }) +
            '</div>' +
            '<div id="role-fields-agent" class="role-fields">' +
              field("auth-company", "text", "Agency / company name", { ac: "organization", cap: "words", noicon: true }) +
            '</div>' +

            '<div class="auth-error-toast" id="au-step-error" role="alert"></div>' +
            '<button type="submit" class="btn-primary" id="au-next-btn"><span id="au-next-label">Continue as Buyer</span>' + ico(I.arrow, 20) + '</button>' +
            '<p class="au-reassure">' + ico(I.check, 14) + 'Free to start · takes about a minute</p>' +
          '</div>' +

          '<div class="au-pane" data-pane="2" hidden>' +
            '<div class="au-summary"><span id="au-summary-text">Joining as <b>Buyer</b></span><button type="button" class="au-linkbtn" data-au="back">Edit</button></div>' +
            field("auth-email", "email", "Email address", { name: "email", ac: "email", mode: "email" }) +
            '<div class="form-group">' +
              '<div class="input-wrapper">' +
                '<input type="password" id="auth-password" name="password" placeholder=" " autocomplete="new-password" />' +
                '<label for="auth-password">Password (min. 8 characters)</label>' +
                '<button type="button" class="toggle-pw" data-au="toggle-pw" data-target="auth-password" aria-label="Show password" aria-pressed="false">' + ico(I.eye) + '</button>' +
              '</div>' +
              '<div class="strength-meter"><div class="strength-bar" id="pw-strength"></div></div>' +
              '<div class="au-strength-row"><span id="pw-strength-label">Use 8+ characters</span><span>Tip: add a number or symbol</span></div>' +
              '<p class="field-msg" id="msg-auth-password" aria-live="polite"></p>' +
            '</div>' +
            '<div hidden aria-hidden="true"><input type="password" id="auth-password-confirm" name="password-confirm" tabindex="-1" autocomplete="off" /></div>' +
            '<button type="submit" class="btn-primary" id="signup-btn">Create my account</button>' +
            '<div class="auth-error-toast" id="auth-error" role="alert"></div>' +
            '<div class="au-dup" id="au-dup" hidden><button type="button" class="btn-ghost" data-au="dup-login">' + ico(I.arrow, 18) + '<span class="au-gt">Log in with this email instead</span></button></div>' +
            '<p class="au-reassure">' + ico(I.lock, 14) + 'Your details are used only to run your trade profile</p>' +
          '</div>' +
        '</form>' +

        '<div class="au-or">or</div>' +
        '<button type="button" class="btn-ghost" data-au="guest">' + ico(I.compass, 20) + '<span class="au-gt">Browse the market first<small>No account needed. Sign up when you are ready.</small></span></button>' +
        '<div class="auth-footer">Already a member? <button type="button" class="au-linkbtn" data-au="to-login">Log in</button></div>' +
      '</div>' +

      '<div id="login-view" data-au-view="login" style="display:none;">' +
        '<div class="auth-header">' +
          '<p class="au-eyebrow">Member sign-in</p>' +
          '<h1>Welcome <em>back.</em></h1>' +
          '<p class="au-sub">Pick up your orders, prices and relationships where you left off.</p>' +
        '</div>' +
        '<div class="auth-notice" id="login-notice" role="status"></div>' +
        '<div class="au-summary" id="au-remembered" hidden><span>Signing in as <b id="au-remembered-email"></b></span><button type="button" class="au-linkbtn" data-au="forget-email">Not you?</button></div>' +
        '<form id="login-form" novalidate autocomplete="on">' +
          field("login-email", "email", "Email address", { name: "email", ac: "email", mode: "email" }) +
          '<div class="form-group" style="margin-bottom:.4rem">' +
            '<div class="input-wrapper">' +
              '<input type="password" id="login-password" name="password" placeholder=" " autocomplete="current-password" />' +
              '<label for="login-password">Password</label>' +
              '<button type="button" class="toggle-pw" data-au="toggle-pw" data-target="login-password" aria-label="Show password" aria-pressed="false">' + ico(I.eye) + '</button>' +
            '</div>' +
            '<p class="field-msg" id="msg-login-password" aria-live="polite"></p>' +
          '</div>' +
          '<div class="au-forgot-row"><button type="button" class="au-linkbtn" data-au="forgot">Forgot password?</button></div>' +
          '<button type="submit" class="btn-primary" id="login-btn">Log in</button>' +
          '<div class="auth-error-toast" id="login-error" role="alert"></div>' +
        '</form>' +

        '<div hidden id="au-social"><div class="au-or">or continue with</div><div class="social-btns">' +
          '<button type="button" class="btn-social" data-au="oauth" data-provider="Google">Google</button>' +
          '<button type="button" class="btn-social" data-au="oauth" data-provider="LinkedIn">LinkedIn</button></div></div>' +

        '<div class="au-or">or</div>' +
        '<button type="button" class="btn-ghost" data-au="guest">' + ico(I.compass, 20) + '<span class="au-gt">Browse the market first<small>See distributors and categories without signing in.</small></span></button>' +
        '<div class="auth-footer">New to GoodsbarnX? <button type="button" class="au-linkbtn" data-au="to-signup">Create a free account</button></div>' +
      '</div>' +

      proofList('au-proof-mobile') +
    '</div></div>' +
    '</div>';

  // ---------------------------------------------------------- state & utils
  var state = { step: 1, role: "buyer", touched: {}, view: "signup" };
  var LS_KEY = "gbx.lastLoginEmail";

  function $(id) { return document.getElementById(id); }
  function setText(id, t) { var el = $(id); if (el) el.textContent = t; }
  function isEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v); }
  function phoneDigits(v) {
    var d = String(v || "").replace(/\D/g, "");
    if (d.length > 10 && d.indexOf("234") === 0) d = d.slice(3);
    if (d.length === 11 && d.charAt(0) === "0") d = d.slice(1);
    return d;
  }

  function mark(input, st, msg) {
    var w = input.closest(".input-wrapper");
    if (w) { w.classList.remove("success", "error"); if (st) w.classList.add(st); }
    var m = $("msg-" + input.id);
    if (m) m.textContent = st === "error" ? (msg || "") : "";
    if (st === "error") input.setAttribute("aria-invalid", "true"); else input.removeAttribute("aria-invalid");
  }

  var RULES = {
    "auth-name":     function (v) { v = v.trim(); return v.length === 0 ? [null] : v.length >= 2 ? ["success"] : ["error", "Enter your full name"]; },
    "auth-phone":    function (v) { if (!v.length) return [null]; return phoneDigits(v).length === 10 && /^[789]/.test(phoneDigits(v)) ? ["success"] : ["error", "Use a Nigerian number, e.g. 803 123 4567"]; },
    "auth-business": function (v) { v = v.trim(); return v.length === 0 ? [null] : v.length >= 2 ? ["success"] : ["error", "Enter your business name"]; },
    "auth-company":  function (v) { v = v.trim(); return v.length === 0 ? [null] : v.length >= 2 ? ["success"] : ["error", "Enter your agency or company name"]; },
    "auth-email":    function (v) { v = v.trim(); return v.length === 0 ? [null] : isEmail(v) ? ["success"] : ["error", "Enter a valid email address"]; },
    "login-email":   function (v) { v = v.trim(); return v.length === 0 ? [null] : isEmail(v) ? ["success"] : ["error", "Enter a valid email address"]; },
    "auth-password": function (v) { return v.length === 0 ? [null] : v.length >= 8 ? ["success"] : ["error", "Use at least 8 characters"]; }
  };

  function validateField(input, live) {
    var rule = RULES[input.id];
    if (!rule) return true;
    var r = rule(input.value);
    if (live && r[0] === "error" && !state.touched[input.id]) { mark(input, null); return false; }
    mark(input, r[0], r[1]);
    return r[0] === "success";
  }

  function scorePassword(v) {
    var s = 0;
    if (v.length >= 8) s++;
    if (/[A-Z]/.test(v)) s++;
    if (/[0-9]/.test(v)) s++;
    if (/[^A-Za-z0-9]/.test(v)) s++;
    return s;
  }
  function updateStrength() {
    var pw = $("auth-password"), bar = $("pw-strength"), lab = $("pw-strength-label");
    if (!pw || !bar) return;
    var v = pw.value, s = scorePassword(v);
    bar.style.width = (v.length ? (s / 4) * 100 : 0) + "%";
    bar.style.background = s <= 1 ? "#f87171" : s === 2 ? "#f59e0b" : s === 3 ? "#34d399" : "#10b981";
    if (lab) lab.textContent = !v.length ? "Use 8+ characters" : v.length < 8 ? "Too short" : s <= 1 ? "Weak" : s === 2 ? "Okay" : s === 3 ? "Strong" : "Excellent";
    var c = $("auth-password-confirm"); if (c) c.value = v;
  }

  function setRole(role) {
    if (!ROLE_COPY[role]) role = "buyer";
    state.role = role;
    try { selectedSignupRole = role; } catch (e) { /* app.js not ready */ }

    var idx = role === "buyer" ? 0 : role === "distributor" ? 1 : 2;
    var slider = $("role-slider"); if (slider) slider.style.transform = "translateX(" + (idx * 100) + "%)";
    var btns = shell.querySelectorAll(".role-btn");
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute("data-role") === role;
      btns[i].classList.toggle("active", on);
      btns[i].setAttribute("aria-checked", on ? "true" : "false");
    }
    var d = $("role-fields-distributor"), a = $("role-fields-agent");
    if (d) d.classList.toggle("active", role === "distributor");
    if (a) a.classList.toggle("active", role === "agent");

    var c = ROLE_COPY[role], box = $("au-benefit");
    if (box) {
      var html = '<p class="au-benefit-title"></p><ul>';
      for (var j = 0; j < c.bullets.length; j++) html += "<li>" + ico(I.check, 15) + "<span></span></li>";
      box.innerHTML = html + "</ul>";
      var titleEl = box.querySelector(".au-benefit-title");
      if (titleEl) titleEl.textContent = c.title;
      var spans = box.querySelectorAll("li span");
      for (var k = 0; k < spans.length; k++) spans[k].textContent = c.bullets[k];
      box.classList.remove("swap"); void box.offsetWidth; box.classList.add("swap");
    }
    setText("au-next-label", "Continue as " + c.label);
    var sb = $("signup-btn");
    if (sb) {
      var lbl = "Create my " + c.label.toLowerCase() + " account";
      if (!sb.disabled) sb.textContent = lbl;
    }
  }

  function renderStep(focus) {
    var p1 = shell.querySelector('[data-pane="1"]'), p2 = shell.querySelector('[data-pane="2"]');
    if (!p1 || !p2) return;
    p1.hidden = state.step !== 1;
    p2.hidden = state.step !== 2;
    var fill = $("au-steps-fill"); if (fill) fill.style.width = state.step === 1 ? "50%" : "100%";
    setText("au-steps-label", state.step === 1 ? "Step 1 of 2 · About you" : "Step 2 of 2 · Secure your account");

    var h1 = $("au-h1");
    if (state.step === 1) {
      setText("au-eyebrow", "Create your trade profile");
      if (h1) h1.innerHTML = 'Trade with people <em>you trust.</em>';
      setText("au-sub", "Verified distributors and buyers across the South-East. Your prices, your terms, one place.");
    } else {
      setText("au-eyebrow", "Almost there");
      if (h1) h1.innerHTML = 'Secure your <em>account.</em>';
      setText("au-sub", "An email and a password, and you are in the market.");
      var nm = ($("auth-name") && $("auth-name").value || "").trim().split(/\s+/)[0] || "";
      var sum = $("au-summary-text");
      if (sum) {
        sum.textContent = "";
        sum.appendChild(document.createTextNode("Joining as "));
        var b = document.createElement("b"); b.textContent = ROLE_COPY[state.role].label; sum.appendChild(b);
        if (nm) sum.appendChild(document.createTextNode(" · " + nm));
      }
    }
    if (focus) {
      var target = state.step === 1 ? $("auth-name") : $("auth-email");
      if (target) { try { target.focus({ preventScroll: false }); } catch (e) { target.focus(); } }
    }
  }
  function goStep(n, focus) { state.step = n; renderStep(!!focus); }

  function validateStep1(silent) {
    var ids = ["auth-name", "auth-phone"];
    if (state.role === "distributor") ids.push("auth-business");
    if (state.role === "agent") ids.push("auth-company");
    var first = null, ok = true;
    ids.forEach(function (id) {
      var el = $(id); if (!el) return;
      state.touched[id] = true;
      var empty = !el.value.trim();
      var good = validateField(el, false);
      if (empty) mark(el, "error", id === "auth-phone" ? "Enter your phone number" : "This field is required");
      if (!good) { ok = false; if (!first) first = el; }
    });
    if (first && !silent) { try { first.focus(); } catch (e) { /* noop */ } }
    return ok;
  }
  function validateStep2() {
    var em = $("auth-email"), pw = $("auth-password"), first = null, ok = true;
    if (!em || !pw) return false;
    state.touched["auth-email"] = state.touched["auth-password"] = true;
    if (!em.value.trim()) { mark(em, "error", "Enter your email address"); ok = false; first = em; }
    else if (!validateField(em, false)) { ok = false; first = em; }
    if (!pw.value) { mark(pw, "error", "Choose a password"); ok = false; first = first || pw; }
    else if (!validateField(pw, false)) { ok = false; first = first || pw; }
    if (first) { try { first.focus(); } catch (e) { /* noop */ } }
    return ok;
  }

  function visibleView() {
    var l = $("login-view");
    return l && l.style.display !== "none" ? "login" : "signup";
  }
  function syncView(userAction) {
    var v = visibleView(), changed = v !== state.view;
    state.view = v;
    shell.setAttribute("data-view", v);
    var sw = $("au-top-switch"); if (sw) sw.textContent = v === "login" ? "Create account" : "Log in";
    if (changed) {
      var el = $(v === "login" ? "login-view" : "signup-view");
      if (el) { el.style.animation = "none"; void el.offsetWidth; el.style.animation = ""; }
      try { window.scrollTo(0, 0); } catch (e) { /* noop */ }
    }
    if (userAction && changed) {
      var f = v === "login" ? (($("login-email") && $("login-email").value) ? $("login-password") : $("login-email")) : (state.step === 1 ? $("auth-name") : $("auth-email"));
      if (f) { try { f.focus(); } catch (e) { /* noop */ } }
    }
    if (v === "login") {
      setTimeout(function () { var le = $("login-email"); if (le && le.value) validateField(le, false); }, 0);
    }
  }
  function showLogin(prog) {
    var sv = $("signup-view"), lv = $("login-view");
    if (!sv || !lv) return;
    sv.style.display = "none"; lv.style.display = "block";
    var e = $("login-error"); if (e) e.textContent = "";
    syncView(!prog);
  }
  function showSignup(prog) {
    var sv = $("signup-view"), lv = $("login-view");
    if (!sv || !lv) return;
    lv.style.display = "none"; sv.style.display = "block";
    var n = $("login-notice"); if (n) n.textContent = "";
    var e = $("auth-error"); if (e) e.textContent = "";
    syncView(!prog);
  }

  function applyRemembered() {
    var em = _lsGet(LS_KEY), row = $("au-remembered"), inp = $("login-email");
    if (!inp) return false;
    if (em && isEmail(em)) {
      inp.value = em; validateField(inp, false);
      setText("au-remembered-email", em);
      if (row) row.hidden = false;
      return true;
    }
    if (row) row.hidden = true;
    return false;
  }

  function _runAuth(fn, btn, errId) {
    if (btn) btn.disabled = true;
    return Promise.resolve()
      .then(function () {
        if (typeof fn !== "function") {
          var el = $(errId);
          if (el) el.textContent = "The sign-in module did not load. Please refresh the page and try again.";
          return;
        }
        return fn();
      })
      .catch(function (err) {
        var el2 = $(errId);
        if (el2) el2.textContent = (err && err.message) || "Something went wrong. Please try again.";
      })
      .then(function () { if (btn) btn.disabled = false; });
  }

  function submitSignup(e) {
    var btn = $("signup-btn");
    if (btn && btn.disabled) return;
    var err = $("au-step-error"); if (err) err.textContent = "";
    if (state.step === 1) {
      if (validateStep1()) { goStep(2, true); return; }
      if (err) err.textContent = "Please complete the highlighted fields to continue.";
      return;
    }
    if (!validateStep1(true)) {
      goStep(1, false);
      var se = $("au-step-error");
      if (se) se.textContent = "Some details went missing. Please check and continue.";
      return;
    }
    if (!validateStep2()) return;
    updateStrength();
    var ae = $("auth-error"); if (ae) ae.textContent = "";
    _runAuth(window.handleSignup, btn, "auth-error");
  }

  function submitLogin(e) {
    var btn = $("login-btn");
    if (btn && btn.disabled) return;
    var em = $("login-email"), pw = $("login-password"), ok = true, first = null;
    if (!em || !pw) return;
    state.touched["login-email"] = true;
    if (!em.value.trim()) { mark(em, "error", "Enter your email address"); ok = false; first = em; }
    else if (!validateField(em, false)) { ok = false; first = em; }
    if (!pw.value) { mark(pw, "error", "Enter your password"); ok = false; first = first || pw; }
    else mark(pw, null);
    if (!ok) { if (first) { try { first.focus(); } catch (x) { /* noop */ } } return; }
    var le = $("login-error"); if (le) le.textContent = "";
    _runAuth(window.handleLogin, btn, "login-error");
  }

  function gbxSubmit(e, kind) {
    if (e && e.preventDefault) e.preventDefault();
    if (kind === "login") submitLogin(e); else submitSignup(e);
    return false;
  }

  function togglePw(inputId, btn) {
    var input = $(inputId); if (!input) return;
    var show = input.type === "password";
    input.type = show ? "text" : "password";
    if (btn) {
      btn.innerHTML = ico(show ? I.eyeoff : I.eye);
      btn.setAttribute("aria-pressed", show ? "true" : "false");
      btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
    }
  }

  // ---------------------------------------------------------- mount
  var oldStyle = null, savedHtml = shell.innerHTML, newStyle = null, fontLink = null;
  try {
    var styles = document.getElementsByTagName("style");
    for (var s = 0; s < styles.length; s++) {
      if (styles[s].textContent.indexOf("#auth-shell") !== -1 && styles[s].textContent.indexOf("Industrial Elegance") !== -1) { oldStyle = styles[s]; break; }
    }
    newStyle = document.createElement("style");
    newStyle.id = "gbx-auth-ui-style";
    newStyle.textContent = CSS;
    document.head.appendChild(newStyle);
    if (oldStyle) oldStyle.disabled = true;

    if (!document.querySelector('link[href*="family=Fraunces"]')) {
      fontLink = document.createElement("link");
      fontLink.rel = "stylesheet";
      fontLink.href = "https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,500;0,9..144,600;1,9..144,500&display=swap";
      document.head.appendChild(fontLink);
    }

    shell.innerHTML = TEMPLATE;
    window.__gbxAuthUi = {
      rev: 1,
      setRole: setRole,
      goStep: goStep,
      getRole: function () { return state.role; },
      close: function () { shell.style.display = "none"; },
      open: function () { shell.style.display = ""; }
    };
  } catch (err) {
    try { shell.innerHTML = savedHtml; } catch (e1) { /* noop */ }
    if (newStyle && newStyle.parentNode) newStyle.parentNode.removeChild(newStyle);
    if (fontLink && fontLink.parentNode) fontLink.parentNode.removeChild(fontLink);
    if (oldStyle) oldStyle.disabled = false;
    if (window.console) console.warn("[GoodsbarnX/auth-ui] fell back to the original login:", err && err.message);
    return;
  }

  // ------------------------------------------------------------- events
  shell.addEventListener("click", function (e) {
    var t = e.target.closest ? e.target.closest("[data-au]") : null;
    if (!t || !shell.contains(t)) return;
    var a = t.getAttribute("data-au");
    switch (a) {
      case "role":        setRole(t.getAttribute("data-role")); break;
      case "back":        goStep(1, true); break;
      case "to-login":    showLogin(); break;
      case "to-signup":   showSignup(); break;
      case "top-switch":  if (visibleView() === "login") showSignup(); else showLogin(); break;
      case "toggle-pw":   togglePw(t.getAttribute("data-target"), t); break;
      case "dup-login":
        var se = $("auth-email"), lo = $("login-email");
        if (se && lo) { lo.value = se.value.trim(); validateField(lo, false); }
        showLogin(false);
        break;
      case "forgot":      e.preventDefault(); if (typeof window.openForgotPasswordModal === "function") window.openForgotPasswordModal(); break;
      case "guest":       if (typeof window.continueAsGuest === "function") window.continueAsGuest(); break;
      case "oauth":       gbxOAuth(t.getAttribute("data-provider")); break;
      case "forget-email":
        _lsSet(LS_KEY, "");
        var li = $("login-email"); if (li) { li.value = ""; mark(li, null); }
        var row = $("au-remembered"); if (row) row.hidden = true;
        if (li) { try { li.focus(); } catch (x) { /* noop */ } }
        break;
    }
  });

  shell.addEventListener("input", function (e) {
    var el = e.target;
    if (!el || !el.id) return;
    if (el.id === "auth-password") { updateStrength(); validateField(el, true); return; }
    if (RULES[el.id]) validateField(el, true);
    var se = $("au-step-error"); if (se && se.textContent) se.textContent = "";
  });
  shell.addEventListener("focusout", function (e) {
    var el = e.target;
    if (!el || !el.id || !RULES[el.id]) return;
    state.touched[el.id] = true;
    validateField(el, false);
  });
  shell.addEventListener("submit", function (e) {
    var f = e.target;
    if (!f || (f.id !== "signup-form" && f.id !== "login-form")) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (f.id === "login-form") submitLogin(e); else submitSignup(e);
  }, false);

  if (window.MutationObserver) {
    var sv = $("signup-view"), lv = $("login-view");
    if (sv && lv) {
      var mo = new MutationObserver(function () { syncView(false); });
      mo.observe(sv, { attributes: true, attributeFilter: ["style"] });
      mo.observe(lv, { attributes: true, attributeFilter: ["style"] });
    }
  }

  // ----------------------------------------------- auth-state integration
  function updateDup() {
    var box = $("au-dup"), msg = $("auth-error");
    if (!box || !msg) return;
    box.hidden = !/already exists/i.test(msg.textContent || "");
  }
  if (window.MutationObserver) {
    var ae = $("auth-error");
    if (ae) new MutationObserver(updateDup).observe(ae, { childList: true, characterData: true, subtree: true });
  }

  function resetSignupFlow() {
    var f = $("signup-form"); if (f) f.reset();
    var wraps = shell.querySelectorAll(".input-wrapper");
    for (var i = 0; i < wraps.length; i++) wraps[i].classList.remove("success", "error");
    var msgs = shell.querySelectorAll(".field-msg");
    for (var j = 0; j < msgs.length; j++) msgs[j].textContent = "";
    ["auth-password", "login-password"].forEach(function (id) {
      var inp = $(id); if (inp) inp.type = "password";
    });
    var eyes = shell.querySelectorAll(".toggle-pw");
    for (var k = 0; k < eyes.length; k++) {
      eyes[k].innerHTML = ico(I.eye);
      eyes[k].setAttribute("aria-pressed", "false");
      eyes[k].setAttribute("aria-label", "Show password");
    }
    var se = $("au-step-error"); if (se) se.textContent = "";
    var ae2 = $("auth-error"); if (ae2) ae2.textContent = "";
    var le2 = $("login-error"); if (le2) le2.textContent = "";
    state.touched = {};
    state.step = 1;
    setRole("buyer");
    renderStep(false);
    updateStrength();
  }

  window.addEventListener("auth-state-changed", function (ev) {
    var d = ev && ev.detail;
    if (d && d.user) {
      // Source of truth is the email on the event — never a stale variable.
      var email = (d.email || "").trim().toLowerCase();
      if (email && isEmail(email)) _lsSet(LS_KEY, email);
      resetSignupFlow();
    } else {
      resetSignupFlow();
      applyRemembered();
    }
  });

  // ------------------------------------------------- legacy globals
  function gbxOAuth(provider) {
    var el = $("login-error");
    if (el) el.textContent = provider + " sign-in is not enabled yet. Please use your email and password.";
  }
  function exportLegacy() {
    window.setAuthRole = setRole;
    window.showLoginView = function () { showLogin(true); };
    window.showSignupView = function () { showSignup(true); };
    try { selectedSignupRole = state.role; } catch (e) { /* not declared yet */ }
    window.gbxSubmit = gbxSubmit;
    window.gbxOAuth = gbxOAuth;
    window.togglePasswordVisibility = function (id, btn) { togglePw(id, btn); };
    window.validateName = function (i) { validateField(i, true); };
    window.validateEmail = function (i) { validateField(i, true); };
    window.validatePhone = function (i) { validateField(i, true); };
    window.validatePassword = function () { updateStrength(); };
    window.validateConfirmPassword = function () { /* confirm mirrors password */ };
  }
  exportLegacy();
  document.addEventListener("DOMContentLoaded", exportLegacy);
  window.addEventListener("load", exportLegacy);

  // ------------------------------------------------------------- init
  setRole("buyer");
  renderStep(false);
  var returning = applyRemembered();
  if (returning) {
    var sv2 = $("signup-view"), lv2 = $("login-view");
    if (sv2 && lv2) { sv2.style.display = "none"; lv2.style.display = "block"; }
  }
  syncView(false);
})();
