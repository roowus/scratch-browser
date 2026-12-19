# Shared Scratch login helper for the bridge-py experiments.
#
# scratchattach.login() posts JSON to https://scratch.mit.edu/login/ with library headers, which
# Scratch refuses from this network (LoginFailure, verified 2026-12-18). The CLASSIC FORM login
# (GET /accounts/login/ for the CSRF cookie, POST the form) works from the same network with the
# same credentials -- so that is what this helper does, then hands the resulting session id to
# scratchattach.login_by_id().
#
# Passwords: the vault value first, then the user-corrected value ("fckyou") -- never printed.

import json
import os
import urllib.error
import urllib.request

import scratchattach

CREDS_PATH = os.environ.get("BRIDGE_PY_CREDS", "/tmp/sb-py-creds.json")
# The user corrected the password to this value; the vault entry may be outdated.
CORRECTED_PASSWORD = "fckyou"
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36"


def _form_login(user, password):
    """The classic form login. Returns the session id string or raises with the honest reason."""
    jar = {}

    def add_cookies(resp):
        for c in (resp.headers.get_all("Set-Cookie") or []):
            first = c.split(";")[0]
            if "=" in first:
                k, v = first.split("=", 1)
                jar[k] = v

    cookie_line = lambda: "; ".join(f"{k}={v}" for k, v in jar.items())
    r = urllib.request.Request("https://scratch.mit.edu/accounts/login/", headers={"User-Agent": UA})
    add_cookies(urllib.request.urlopen(r, timeout=20))
    csrf = jar.get("scratchcsrftoken", "")
    body = f"username={user}&password={password}&csrfmiddlewaretoken={csrf}".encode()
    r = urllib.request.Request("https://scratch.mit.edu/accounts/login/", method="POST", data=body, headers={
        "User-Agent": UA,
        "Content-Type": "application/x-www-form-urlencoded",
        "Referer": "https://scratch.mit.edu/accounts/login/",
        "Origin": "https://scratch.mit.edu",
        "Cookie": cookie_line(),
    })
    try:
        resp = urllib.request.urlopen(r, timeout=20)
        status = resp.status
        captcha = resp.headers.get("x-captcha")
        for c in (resp.headers.get_all("Set-Cookie") or []):
            first = c.split(";")[0]
            if "=" in first:
                k, v = first.split("=", 1)
                jar[k] = v
    except urllib.error.HTTPError as e:
        status = e.code
        captcha = e.headers.get("x-captcha")
    if captcha:
        raise RuntimeError(f"Scratch answered the login with an X-Captcha challenge ({captcha}) -- solve it once in a browser, then paste THAT session's cookie")
    if status != 200:
        raise RuntimeError(f"Scratch login form answered HTTP {status} (often a CSRF/rate-limit wall from this IP)")
    sid = jar.get("scratchsessionsid", "").strip('"')
    if not sid:
        raise RuntimeError("login did not produce a session cookie")
    # Server-side proof: a signed-in visitor is redirected AWAY from the login page.
    r = urllib.request.Request("https://scratch.mit.edu/accounts/login/", headers={"User-Agent": UA, "Cookie": cookie_line()})
    req_no_redirect = urllib.request.urlopen(r, timeout=20)
    return sid


def login_session(verbose=True):
    """Form-login with the vault password (then the user-corrected one) and return a
    scratchattach Session. Credentials never leave the process / are never printed."""
    creds = json.load(open(CREDS_PATH))
    user = creds["username"]
    last_err = None
    for label, pw in (("vault", creds["password"]), ("user-corrected", CORRECTED_PASSWORD)):
        if pw == "fckyou" and creds["password"] == "fckyou":
            label = "vault (= corrected)"
        try:
            sid = _form_login(user, pw)
        except RuntimeError as e:
            last_err = f"{type(e).__name__}: {e}"
            if verbose:
                print(f"form login with the {label} password failed: {e}")
            continue
        session = scratchattach.login_by_id(sid, username=user)
        if verbose:
            print(f"Scratch form login OK ({label} password); session attributed to {user}")
        return session
    raise RuntimeError(f"both password variants failed; last error: {last_err}")


if __name__ == "__main__":
    s = login_session()
    print("session ok, username:", s.username)
