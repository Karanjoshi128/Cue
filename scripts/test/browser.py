"""
The checks scripts/run-browser-tests.mjs makes in Chromium. That script starts
everything they need, so run it, not this file.

Each check prints one line, "ok ..." or "FAIL ...". A failed one also leaves a
screenshot in .test-results/. Words after the command pick the checks with one
of them in their name.
"""
import asyncio
import base64
import json
import os
import re
import sys
import time
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlparse

from playwright.async_api import async_playwright, expect

BASE = os.environ["CUE_TEST_APP_URL"]
if urlparse(BASE).hostname != "localhost":
    sys.exit("These checks are only for a Cue on this machine.")
CODE = os.environ["CUE_TEST_CODE"]
OUT = Path(os.environ["CUE_TEST_OUT"])

OWNER = "maya@northwind.example"  # also a platform admin, see run-browser-tests.mjs
MANAGER = "sam@northwind.example"
BAKER = "theo@lakeside.example"  # 120 published posts, a draft, a failed one and five automations, see queue-seed.ts
SESSION_COOKIE = "sb-localhost-auth-token"
SCREENS = {"computer": {"width": 1440, "height": 900}, "phone": {"width": 390, "height": 844}}
# More at once is slower: every page is drawn by the processor.
AT_ONCE = max(2, min(4, (os.cpu_count() or 4) // 4))
CHECK_TIMEOUT_S = 120
# No other address can be found, not even after a redirect.
ONLY_THIS_MACHINE = "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost"
expect.set_options(timeout=15_000)

FAULTS = ("We missed a cue", "Application error", "Internal Server Error", "This page couldn’t load")

# The first thing that is too wide and makes the page scroll sideways, or null.
# On a computer the app's pages scroll inside #app-panel, not in the window.
STICKS_OUT = """() => {
  for (const box of [document.documentElement, document.querySelector('#app-panel')]) {
    if (!box || box.scrollWidth <= box.clientWidth) continue;
    const edge = box.getBoundingClientRect().left + box.clientWidth;
    const all = [...box.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > edge + 1);
    const e = all.at(-1) ?? box;
    return `${box.scrollWidth - box.clientWidth}px: <${e.tagName.toLowerCase()} class="${e.className}">`;
  }
  return null;
}"""


class Visitor:
    """A person in their own browser window: nothing is shared with the others."""

    def __init__(self, browser, state=None):
        self.browser, self.state = browser, state
        self.problems = []

    async def __aenter__(self):
        self.context = await self.browser.new_context(
            viewport=SCREENS["computer"], storage_state=self.state, timezone_id="Asia/Kolkata", locale="en-GB",
            reduced_motion="reduce",
        )
        self.page = await self.context.new_page()
        self.page.on("pageerror", lambda e: self.problems.append(f"script error: {e}"))
        self.page.on("console", self._console)
        self.page.on("response", lambda r: r.status >= 500 and self.problems.append(f"{r.status} from {r.url}"))
        return self

    async def __aexit__(self, kind, error, trace):
        if error:
            try:
                await self.page.screenshot(path=str(OUT / f"browser-{asyncio.current_task().get_name()}.png"))
            except Exception:
                pass
        await self.context.close()

    def _console(self, message):
        # Anything from outside can't load here (see ONLY_THIS_MACHINE).
        here = urlparse(message.location.get("url", "")).hostname in (None, "", "localhost")
        if message.type == "error" and here:
            self.problems.append(f"console: {message.text} ({message.location.get('url', '')})")

    async def go(self, path):
        """Goes to a page and waits until it is ready. What is typed or clicked sooner can be lost.

        Only for a page this visitor hasn't seen: the second time, the pages it links to come
        from the browser's cache, and Chromium never reports those as done.
        """
        return await self.page.goto(BASE + path, wait_until="networkidle")

    async def open(self, path, status=200):
        """Goes to a page and checks that it is whole: no error, a heading, and room for it on a computer and a phone."""
        self.problems.clear()
        response = await self.go(path)
        assert response.status == status, f"{path} answered {response.status}"
        await expect(self.page.locator("h1").first).to_be_visible()
        text = await self.page.inner_text("body")
        for fault in FAULTS:
            assert fault not in text, f"{path} shows “{fault}”"
        for name in ("phone", "computer"):
            await self.page.set_viewport_size(SCREENS[name])
            await self.page.evaluate("() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))")
            wider = await self.page.evaluate(STICKS_OUT)
            assert not wider, f"{path} is wider than a {name} by {wider}"
        return text

    def assert_no_problems(self):
        assert not self.problems, "; ".join(dict.fromkeys(self.problems))

    async def links(self):
        return set(await self.page.eval_on_selector_all("a[href]", "all => all.map((a) => a.getAttribute('href'))"))

    async def session(self):
        """The sign-in session in this browser's cookies, or None."""
        jar = {c["name"]: c for c in await self.context.cookies(BASE)}
        names = [SESSION_COOKIE] if SESSION_COOKIE in jar else sorted(n for n in jar if n.startswith(SESSION_COOKIE + "."))
        if not names:
            return None
        value = "".join(jar[n]["value"] for n in names).removeprefix("base64-")
        return json.loads(base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)))

    async def assert_https_only(self):
        """Checks that no cookie Cue left in this browser would travel over plain http."""
        jar = await self.context.cookies()
        assert jar, "there are no cookies to check"
        loose = [c["name"] for c in jar if not c["secure"]]
        assert not loose, f"not limited to HTTPS: {', '.join(loose)}"

    async def set_session(self, session):
        value = "base64-" + base64.urlsafe_b64encode(json.dumps(session).encode()).decode().rstrip("=")
        await self.context.clear_cookies()
        await self.context.add_cookies([{"name": SESSION_COOKIE, "value": value, "url": BASE}])


async def sign_in(visitor, email, code=CODE):
    page = visitor.page
    await visitor.go("/login")
    await page.get_by_label("Work email").fill(email)
    await page.get_by_role("button", name="Email me a sign-in code").click()
    await page.get_by_label("Sign-in code").fill(code)
    await page.get_by_role("button", name="Verify and sign in").click()


# ---------------------------------------------------------------- public pages

EVERYWHERE = {"/privacy", "/terms", "/data-deletion", "/contact", "/refund-policy", "/shipping-policy"}
NETWORKS = ("LinkedIn", "Instagram", "YouTube")
# What the Meta, Google, LinkedIn and Razorpay reviewers look for on each page:
# words it must show and links it must have.
PUBLIC_PAGES = {
    "/": (("Cue", *NETWORKS), EVERYWHERE | {"/login", "/pricing"}),
    "/about": (("Cue", *NETWORKS), EVERYWHERE),
    "/pricing": (("Free", "Pro", "Agency"), EVERYWHERE),
    "/login": (("Sign in", *NETWORKS), {"/privacy", "/terms"}),
    "/help": (("Cue",), EVERYWHERE),
    "/contact": (("Cue",), EVERYWHERE),
    "/privacy": (
        ("Privacy Policy", "YouTube API Services", "Limited Use", *NETWORKS),
        EVERYWHERE | {"https://www.youtube.com/t/terms", "https://policies.google.com/privacy", "https://myaccount.google.com/permissions"},
    ),
    "/terms": (("Terms of Service", "YouTube API Services"), EVERYWHERE | {"https://www.youtube.com/t/terms"}),
    "/data-deletion": (("Data Deletion", *NETWORKS), EVERYWHERE | {"https://myaccount.google.com/permissions"}),
    "/refund-policy": (("Refund",), EVERYWHERE),
    "/shipping-policy": (("Delivery",), EVERYWHERE),
}


def public_page(path):
    async def check(browser, _states):
        words, links = PUBLIC_PAGES[path]
        async with Visitor(browser) as v:
            text = (await v.open(path)).lower()  # some of it is shown in capitals
            for word in words:
                assert word.lower() in text, f"{path} no longer says “{word}”"
            missing = links - await v.links()
            assert not missing, f"{path} no longer links to {', '.join(sorted(missing))}"
            if path == "/":
                assert "Cue" in await v.page.locator("h1").first.text_content(), "the home page's heading no longer names Cue"
            if path == "/pricing":
                for plan in ("Free", "Pro", "Agency"):
                    await expect(v.page.get_by_role("article", name=plan, exact=True)).to_contain_text(re.compile(r"₹\d"))
            v.assert_no_problems()
    return check


async def strangers_are_kept_out(browser, _states):
    async with Visitor(browser) as v:
        for path in ("/dashboard", "/queue", "/composer", "/settings"):
            await v.page.goto(BASE + path)
            assert urlparse(v.page.url).path == "/login", f"{path} opened without signing in"
        await v.open("/admin", status=404)
        ask = v.context.request
        for method, path, status in (
            ("GET", "/api/v1/posts", 401),
            ("POST", "/api/cron/publish", 401),
            ("POST", "/api/upload", 401),
            ("GET", "/api/health", 200),
        ):
            answer = await ask.fetch(BASE + path, method=method)
            assert answer.status == status, f"{method} {path} answered {answer.status}, not {status}"
    # Told to go away before the rest of their request has come, not after: it isn't kept in memory.
    reader, writer = await asyncio.open_connection("localhost", urlparse(BASE).port)
    writer.write(b"POST /api/mcp HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 900000\r\n\r\n{")
    answer = await asyncio.wait_for(reader.readline(), 20)
    writer.close()
    assert b" 401 " in answer, f"half a request was answered with {answer}"


# ------------------------------------------------------------------ signing in

async def signing_in(browser, _states):
    async with Visitor(browser) as v:
        await sign_in(v, MANAGER, code="111111")
        await expect(v.page.get_by_text("That code is wrong or has expired.")).to_be_visible()
        assert not await v.session(), "a wrong code signed someone in"
        for code in ("429429", CODE):  # the first is answered with "too many tries", see fake-auth.mjs
            await v.page.get_by_label("Sign-in code").fill(code)
            await v.page.get_by_role("button", name="Verify and sign in").click()
            if code != CODE:
                await expect(v.page.get_by_text("Too many tries.")).to_be_visible()
        await v.page.wait_for_url("**/dashboard")
        await expect(v.page.locator("h1").first).to_be_visible()
        await v.assert_https_only()

        # An hour later: the next page view renews the session. The cookie put in here has no
        # HTTPS limit, like the ones from before Cue set it: renewing adds it.
        before = await v.session()
        await v.set_session({**before, "expires_at": int(time.time()) - 60})
        await v.open("/queue")
        after = await v.session()
        assert after["refresh_token"] != before["refresh_token"], "an old session wasn't renewed"
        assert after["expires_at"] > time.time(), "the renewed session has already expired"
        await v.assert_https_only()

        # One the sign-in server no longer knows ends at the login page.
        await v.set_session({**after, "expires_at": int(time.time()) - 60, "refresh_token": "unknown"})
        await v.page.goto(BASE + "/dashboard")
        assert urlparse(v.page.url).path == "/login", "an ended session still opened the dashboard"

    async with Visitor(browser) as v:
        await sign_in(v, MANAGER)
        await v.page.wait_for_url("**/dashboard")
        await v.page.goto(BASE + "/logout")
        assert urlparse(v.page.url).path == "/login"
        assert not await v.session(), "signing out left the session in the browser"
        await v.page.goto(BASE + "/dashboard")
        assert urlparse(v.page.url).path == "/login", "the dashboard opened after signing out"


async def messages_leave_room_on_a_small_phone(browser, _states):
    async with Visitor(browser) as v:
        await v.page.set_viewport_size({"width": 375, "height": 667})
        await sign_in(v, MANAGER, code="111111")
        message = v.page.locator("[data-sonner-toast]", has_text="That code is wrong or has expired.")
        await expect(message).to_be_visible()
        await expect(v.page.locator("[data-sonner-toast]")).to_have_count(1)
        for name in (re.compile("^Resend"), "Different email", "Verify and sign in"):
            button = await v.page.get_by_role("button", name=name).bounding_box()
            box = await message.bounding_box()
            apart = box["y"] + box["height"] <= button["y"] or button["y"] + button["height"] <= box["y"]
            assert apart, f"the message lies over the button {name}"


async def no_code_right_now(browser, _states):
    async def ask(v, email, answer):
        await v.go("/login")
        await v.page.get_by_label("Work email").fill(email)
        await v.page.get_by_role("button", name="Email me a sign-in code").click()
        await expect(v.page.get_by_text(answer)).to_be_visible()

    async with Visitor(browser) as v:
        await ask(v, "busy-hour@example.com", "Cue can't send more sign-in emails right now.")
    async with Visitor(browser) as v:
        await ask(v, "mail-is-down@example.com", "We can't reach the sign-in service.")
    async with Visitor(browser) as v:
        await ask(v, "last-second@example.com", "Use that one, or ask for another in 1 second.")
        await expect(v.page.get_by_role("button", name="Resend code")).to_be_enabled()
    async with Visitor(browser) as v:
        # The code from a moment ago still works, so there must be a place to type it.
        await ask(v, "asked-again@example.com", "Use that one, or ask for another in 43 seconds.")
        await expect(v.page.get_by_role("button", name="Resend in 0:")).to_be_disabled()
        await v.page.get_by_label("Sign-in code").fill(CODE)
        await v.page.get_by_role("button", name="Verify and sign in").click()
        await v.page.wait_for_url("**/onboarding")


async def signing_out_when_the_sign_in_server_is_down(browser, _states):
    async with Visitor(browser) as v:
        await sign_in(v, "cant-sign-out@example.com")
        await v.page.wait_for_url("**/onboarding")
        assert await v.session()
        await v.page.goto(BASE + "/logout")
        await v.page.wait_for_url("**/login")
        assert not await v.session(), "still signed in"


async def a_new_person_starts_with_onboarding(browser, _states):
    async with Visitor(browser) as v:
        await sign_in(v, "newcomer@example.com")
        await v.page.wait_for_url("**/onboarding")
        await expect(v.page.locator("h1").first).to_be_visible()
        v.assert_no_problems()


async def while_the_sign_in_server_is_down(browser, _states):
    async with Visitor(browser) as v:
        async def server_is_down(down):
            await v.context.request.post(BASE + "/auth/v1/down", data={"down": down})

        await sign_in(v, "server-is-down@example.com")
        await v.page.wait_for_url("**/onboarding")
        await v.go("/onboarding?create=1")
        await v.page.get_by_role("button", name="Create workspace").click()
        await v.page.wait_for_url("**/dashboard")

        # A click only loads the page, not the frame around it, which would know what to say.
        await server_is_down(True)
        await v.page.get_by_role("navigation", name="Main").get_by_role("link", name="Automations").click()
        says_why = v.page.get_by_text("Cue can't check your sign-in right now. You're still signed in")
        await expect(says_why).to_be_visible()
        await server_is_down(False)
        await v.page.get_by_role("button", name="Try again").click()
        await expect(v.page.get_by_role("heading", name="Comments that answer back.")).to_be_visible()
        await expect(v.page.get_by_role("navigation", name="Main")).to_be_visible()
        await expect(says_why).to_have_count(0)
        assert urlparse(v.page.url).path == "/automations", f"trying again went to {v.page.url}"

        # In the admin panel a button says it as well, and what was typed is still there.
        # The same when Cue can't be reached at all.
        await v.go("/admin/mailer/campaigns/new")
        name = v.page.get_by_label("Campaign name")
        save = v.page.get_by_role("button", name="Save draft")
        await name.fill("Browser check: not lost")
        await v.context.set_offline(True)
        await save.click()
        await expect(v.page.get_by_text("Couldn't reach Cue. Try again.")).to_be_visible()
        await v.context.set_offline(False)
        await server_is_down(True)
        await save.click()
        await expect(says_why).to_be_visible()
        await expect(name).to_have_value("Browser check: not lost")
        await v.page.get_by_role("link", name="Templates").click()
        await expect(v.page.get_by_role("main").get_by_text("Cue can't check your sign-in right now.")).to_be_visible()
        await server_is_down(False)
        await v.page.get_by_role("button", name="Try again").click()
        await expect(v.page.get_by_role("heading", name="Mailer")).to_be_visible()

        # An assistant that asks to be connected is still asking afterwards.
        app = {"client_name": "Browser check", "redirect_uris": ["http://localhost/done"]}
        client = await (await v.context.request.post(BASE + "/api/oauth/register", data=app)).json()
        await v.go("/oauth/authorize?" + urlencode({
            "response_type": "code", "client_id": client["client_id"], "redirect_uri": "http://localhost/done",
            "code_challenge": "c" * 43, "code_challenge_method": "S256", "state": "s",
        }))
        asks = v.page.get_by_role("heading", name="Allow Browser check?")
        await expect(asks).to_be_visible()
        await server_is_down(True)
        await v.page.get_by_role("button", name="Allow").click()
        await expect(v.page.get_by_role("heading", name="Cue can't check your sign-in")).to_be_visible()
        await server_is_down(False)
        await v.page.get_by_role("button", name="Try again").click()
        await expect(asks).to_be_visible()

        await server_is_down(True)
        for path in ("/queue", "/admin/system"):
            await v.open(path)
            await expect(v.page.get_by_role("heading", name="Cue can't check your sign-in")).to_be_visible()
            assert urlparse(v.page.url).path == path, f"{path} went to {v.page.url}"
        async with v.page.expect_navigation():
            await v.page.get_by_role("link", name="Try again").click()
        assert urlparse(v.page.url).path == "/admin/system", f"trying again went to {v.page.url}"
        answer = await v.context.request.post(BASE + "/api/upload/presign", data={})
        assert answer.status == 503 and "You're still signed in" in await answer.text(), f"an upload was answered {answer.status}"
        assert await v.session(), "it signed them out"
        v.assert_no_problems()


# ------------------------------------------------------------------- the pages

APP_PAGES = ["/dashboard", "/composer", "/calendar", "/queue", "/clients", "/automations", "/replies", "/bio", "/settings", "/guide"]
ADMIN_PAGES = [
    "/admin", "/admin/workspaces", "/admin/users", "/admin/posts", "/admin/accounts", "/admin/api-keys", "/admin/storage",
    "/admin/analytics", "/admin/billing", "/admin/pricing", "/admin/platform", "/admin/system", "/admin/audit", "/admin/themes",
    "/admin/mailer", "/admin/mailer/contacts", "/admin/mailer/templates", "/admin/mailer/sending", "/admin/mailer/do-not-email",
]


def signed_in_page(path):
    async def check(browser, states):
        async with Visitor(browser, states[OWNER]) as v:
            await v.open(path)
            assert urlparse(v.page.url).path == path, f"{path} went to {v.page.url}"
            v.assert_no_problems()
    return check


async def the_admin_panel_is_for_admins(browser, states):
    async with Visitor(browser, states[MANAGER]) as v:
        for path in ("/admin", "/admin/users", "/admin/system", "/admin/system?range=7d"):
            await v.open(path, status=404)


async def response_times(browser, states):
    async with Visitor(browser, states[OWNER]) as v:
        panel = v.page.locator("#response-times")

        async def row(name):
            """What the panel shows for one kind of request: p50, p95, p99, 5xx responses and requests."""
            cells = await panel.locator("tbody tr").filter(has_text=re.compile(f"^{name}")).get_by_role("cell").all_inner_texts()
            return [cell.split("\n")[0] for cell in cells[1:]]

        def ms(shown):
            number, unit = shown.split()
            return float(number) * {"ms": 1, "s": 1000}[unit]

        # No other check calls a webhook, so this row has to be exact.
        for _ in range(25):
            await v.context.request.post(BASE + "/api/webhooks/instagram", data="{}")
        for path in ("/pricing", "/queue", "/admin/system"):
            await v.page.goto(BASE + path)
        # Saved every 30 seconds while the other checks keep Cue busy.
        until = time.time() + 60
        while (webhooks := await row("Webhooks"))[4] != "25":
            assert time.time() < until, f"25 webhook calls are shown as {webhooks}"
            await asyncio.sleep(2)
            await v.page.goto(BASE + "/admin/system")
        assert 1 <= ms(webhooks[0]) <= ms(webhooks[1]) < 10_000, f"a webhook call took {webhooks}"
        assert webhooks[2:4] == ["-", "0"], f"25 calls are too few for a p99, and none failed: {webhooks}"
        for name in ("Public pages", "App pages", "Admin panel", "Static files"):
            requests = (await row(name))[4]
            assert int(requests.replace(",", "")) > 0, f"{name} shows {requests} requests"

        for tab, step in (("7 days", "6 hours"), ("30 days", "day"), ("24 hours", "3 hours")):
            await panel.get_by_role("link", name=tab).click()
            await expect(panel.get_by_role("link", name=tab)).to_have_attribute("aria-current", "page")
            await expect(panel.get_by_text(f"p95 per {step}")).to_be_visible()
            assert (await row("Webhooks"))[4] == "25", f"{tab} shows other numbers"
        await v.open("/admin/system?range=30d")
        v.assert_no_problems()


async def the_log_is_json(browser, states):
    """Every line the server prints is one JSON object, also what Next has to say about a page from an older release."""
    async with Visitor(browser) as v:
        await v.context.request.post(BASE + "/login", headers={"Next-Action": "from-an-older-release"})
        await v.context.request.get(BASE + "/queue?without=a-session")
    lines = (OUT / "app.log").read_text(encoding="utf-8").split("\n")[:-1]
    # The first few are from before Cue had started.
    first = next(i for i, line in enumerate(lines) if line.startswith("{"))
    entries = []
    for line in lines[first:]:
        try:
            entries.append(json.loads(line))
        except ValueError:
            raise AssertionError(f"not JSON: {line[:300]}")
    about = [e for e in entries if "from-an-older-release" in e["message"]]
    assert [(e["level"], e["scope"]) for e in about] == [("warn", "console")], f"what Next said is logged as {about}"
    told = [e for e in entries if e["message"] == "refused" and e["path"] == "/queue" and e["status"] == 401]
    assert told and all(e["level"] == "info" for e in told), f"a visit without a session is logged as {told}"
    faults = [e for e in entries if (e.get("err") or {}).get("status") == 401]
    assert not faults, f"a visit without a session is logged as an error: {faults[:2]}"


# Each way to connect an account: the button, the choice in its menu, where it
# goes and what it asks for. The reviews at Meta, Google and LinkedIn cover
# exactly this, so a change here has to be on purpose.
CONNECT = {
    "instagram": ("Instagram", None, "www.instagram.com", "instagram_business_basic,instagram_business_content_publish"),
    "youtube": ("YouTube", None, "accounts.google.com", "https://www.googleapis.com/auth/youtube.upload openid email profile"),
    "linkedin": ("LinkedIn", "Personal profile", "www.linkedin.com", "openid profile email w_member_social"),
    "linkedin-page": ("LinkedIn", "Company Page", "www.linkedin.com", "rw_organization_admin w_organization_social"),
}


async def ask_to_connect(v, name, client):
    """Clicks on Clients to connect an account, and returns the address of the platform's page without opening it."""
    button, choice, _host, _scope = CONNECT[name]

    async def stay_here(route):  # an empty answer leaves the page as it is
        await route.fulfill(status=204)

    await v.page.route("**/api/oauth/*/start**", stay_here)
    async with v.page.expect_request("**/api/oauth/*/start**") as sent:
        await v.page.get_by_label(f"Connect {button} for {client}", exact=True).click(no_wait_after=True)
        if choice:
            await v.page.get_by_role("menuitem", name=choice).click(no_wait_after=True)
    # What the button really asked for, as it is.
    url = (await sent.value).url
    assert urlparse(url).path == f"/api/oauth/{name}/start", f"{button} {choice or ''} goes to {url}"
    answer = await v.context.request.get(url, max_redirects=0)
    return urlparse(answer.headers["location"])


async def connecting_accounts(browser, states):
    async with Visitor(browser, states[OWNER]) as v:
        await v.open("/clients")
        for name, (_button, _choice, host, scope) in CONNECT.items():
            to = await ask_to_connect(v, name, "Sunmeadow Organics")
            asked = parse_qs(to.query)
            assert to.hostname == host, f"connecting {name} goes to {to.hostname}"
            assert asked["scope"] == [scope], f"connecting {name} asks for {asked['scope'][0]}"
            assert asked["redirect_uri"] == [f"{BASE}/api/oauth/{name}/callback"]

            # The platform sends the person back, and then doesn't answer.
            back = f"{BASE}/api/oauth/{name}/callback?code=silent&state={asked['state'][0]}"
            answer = await v.context.request.get(back, max_redirects=0)
            assert answer.headers["location"] == f"{BASE}/clients?error=connect_failed", f"{name}: {answer.headers['location']}"
            answer = await v.context.request.get(back, max_redirects=0)
            assert answer.headers["location"].endswith("expired"), f"the way back from {name} works twice"
        await v.page.goto(f"{BASE}/clients?error=connect_failed")
        await expect(v.page.get_by_text("Connecting didn't finish")).to_be_visible()


async def connecting_a_linkedin_page(browser, states):
    async with Visitor(browser, states[OWNER]) as v:
        page = v.page
        await v.open("/clients")
        # The second time LinkedIn doesn't say what the Page is called: it keeps the name it has.
        for code, name in (("with-name", "Atlas Fitness Club"), ("no-name", "LinkedIn Page 2414183")):
            to = await ask_to_connect(v, "linkedin-page", "Atlas Fitness")
            await page.goto(f"{BASE}/api/oauth/linkedin-page/callback?code={code}&state={parse_qs(to.query)['state'][0]}")
            assert urlparse(page.url).path == "/clients/linkedin-pages", f"back from LinkedIn at {page.url}"
            await expect(page.get_by_text(name, exact=True)).to_be_visible()
            await page.get_by_role("button", name="Connect 1 Page").click()
            await expect(page.get_by_text("LinkedIn Page connected")).to_be_visible()
            await expect(page.get_by_label("Disconnect Atlas Fitness Club", exact=True)).to_have_count(1)
        await expect(page.get_by_label("Disconnect LinkedIn Page 2414183", exact=True)).to_have_count(0)
        v.assert_no_problems()


# --------------------------------------------------------------------- posting

async def write(visitor, text, client="Sunmeadow Organics", account="LinkedIn"):
    page = visitor.page
    await visitor.go("/composer")
    await page.get_by_role("combobox").first.click()
    await page.get_by_role("option", name=client).click()
    await page.get_by_role("button", name=re.compile(f"{client} {account}")).click()
    await page.get_by_label("Caption", exact=True).fill(text)


def rows_with(page, text):
    """On the page itself: a message above it is a list item too."""
    return page.get_by_role("main").get_by_role("listitem").filter(has_text=text)


def row_with(page, text):
    return rows_with(page, text).first


def messages(visitor, text):
    """The messages on this visitor's page that name the post."""
    return visitor.page.locator("[data-sonner-toast]", has_text=text)


async def section(row):
    """The title above this row in the Queue: Today, Published and so on."""
    return await row.evaluate("(e) => { while (!e.querySelector('h2')) e = e.previousElementSibling; return e.querySelector('h2').textContent; }")


async def choices_are_remembered(browser, states):
    async with Visitor(browser, states[OWNER]) as v:
        # As a Cue from before "HTTPS only" left it. The time zone is still the same.
        await v.context.add_cookies([{"name": "cue_tz", "value": "Asia%2FCalcutta", "url": BASE}])
        await v.go("/calendar")
        await v.page.get_by_role("group", name="View").get_by_role("button", name="List").click()
        await v.page.wait_for_url("**view=list**")
        await v.page.get_by_label("Breadcrumb").get_by_role("button", name="All clients").click()
        await v.page.get_by_role("menuitem", name="Sunmeadow Organics").click()
        await v.page.goto(BASE + "/calendar")
        await expect(v.page.get_by_role("group", name="View").get_by_role("button", name="List")).to_have_attribute("aria-pressed", "true")
        await expect(v.page.get_by_role("button", name="Sunmeadow Organics", exact=True).first).to_be_visible()
        names = {c["name"] for c in await v.context.cookies()}
        assert {"cue_cal", "cue_client", "cue_tz"} <= names, f"only found {names}"
        await v.assert_https_only()


async def drafts_and_schedules(browser, states):
    text = "Browser check: a draft"
    async with Visitor(browser, states[OWNER]) as v:
        page = v.page
        await write(v, text)
        await page.get_by_role("button", name="Save draft").click()
        await page.wait_for_url("**/queue")
        row = row_with(page, text)
        await expect(row.get_by_text("Draft", exact=True)).to_be_visible()

        # Put it on the schedule for tomorrow.
        await row.get_by_text("Edit", exact=True).click()
        await expect(page.get_by_label("Caption", exact=True)).to_have_value(text)
        await page.get_by_label("Caption", exact=True).fill(f"{text}, now scheduled")
        tomorrow = datetime.now() + timedelta(days=1)
        await page.get_by_label("Schedule for").fill(tomorrow.strftime("%Y-%m-%dT10:30"))
        await page.get_by_role("button", name=re.compile("^(Schedule|Reschedule)$")).click()
        await page.wait_for_url("**/calendar")
        await v.go("/queue")
        row = row_with(page, f"{text}, now scheduled")
        await expect(row.get_by_text("Scheduled", exact=True)).to_be_visible()
        await expect(row.get_by_text(re.compile("10:30", re.I))).to_be_visible()

        # And delete it.
        await row.get_by_role("button", name="Delete post").click()
        await page.get_by_role("dialog").get_by_role("button", name="Delete post").click()
        await expect(page.get_by_text("Deleted", exact=True)).to_be_visible()
        await expect(page.get_by_text(text)).to_have_count(0)
        await page.reload()
        await expect(page.locator("h1").first).to_be_visible()
        await expect(page.get_by_text(text)).to_have_count(0)
        v.assert_no_problems()


async def post_now(browser, states):
    text = "Browser check: [slow] post it now"
    async with Visitor(browser, states[OWNER]) as v, Visitor(browser, states[MANAGER]) as other:
        await other.go("/dashboard")
        await write(v, text)
        await v.page.get_by_role("button", name="Post now").click()
        await v.page.wait_for_url("**/calendar")
        # LinkedIn takes its time, and Cue didn't wait for it.
        await v.page.get_by_role("button", name=text).first.click()
        panel = v.page.get_by_role("dialog")
        await expect(panel.get_by_text("Publishing", exact=True)).to_be_visible()
        # A colleague sees it in the Queue, and starts to write a note.
        await other.page.get_by_role("link", name="Queue", exact=True).click()
        row = row_with(other.page, text)
        await expect(row.get_by_text("Publishing", exact=True)).to_be_visible()
        above = await section(row)
        assert above != "Published", above
        await row.get_by_role("button", name="Toggle comments").click()
        await row.get_by_label("Add a note").fill("Half a no")

        # Now it's out, and both screens say so by themselves: in place, and with a message for whoever pressed the button.
        await asyncio.gather(
            expect(messages(v, text)).to_contain_text("Published", timeout=40_000),
            expect(panel.get_by_role("link", name="View post")).to_be_visible(timeout=40_000),
            expect(row.get_by_text("Published", exact=True)).to_be_visible(timeout=40_000),
        )
        await asyncio.sleep(1)
        assert await other.page.locator("[data-sonner-toast]").count() == 0, "the colleague got a message"
        await expect(panel.get_by_text("Publishing", exact=True)).to_have_count(0)
        await expect(row.get_by_label("Add a note")).to_have_value("Half a no")
        link = await row.get_by_role("link", name="View").get_attribute("href")
        assert link.startswith("https://www.linkedin.com/feed/update/urn:li:share:"), link
        # The list isn't put in order again under the colleague's hands. It's under Published as well now.
        assert (still := await section(row)) == above, f"it moved from {above} to {still}"
        for name in ("Publishing", "Published"):
            await tab(other.page, name).click()
            await expect(row.get_by_text("Published", exact=True)).to_be_visible()
        v.assert_no_problems()
        other.assert_no_problems()


async def a_refused_post_says_why(browser, states):
    text, why = "Browser check: [refused] by the platform", "Turned down by the stand-in"
    async with Visitor(browser, states[OWNER]) as v, Visitor(browser, states[MANAGER]) as other:
        page = v.page

        async def the_publisher_comes_by_twice():
            for _ in range(2):
                run = await v.context.request.post(BASE + "/api/cron/publish", headers={"Authorization": f"Bearer {os.environ['CRON_SECRET']}"})
                assert run.ok, f"the publisher answered {run.status}"

        await write(v, text)
        await page.get_by_role("button", name="Post now").click()
        await expect(messages(v, text)).to_contain_text("Cue tries again in a few minutes", timeout=40_000)
        await expect(messages(v, text)).to_contain_text(why)
        await the_publisher_comes_by_twice()
        await expect(messages(v, text).filter(has_text="Couldn't publish")).to_contain_text(why, timeout=40_000)

        # Trying again, from the Queue. A page that is still open from before can't do it a second time.
        await other.go("/queue?status=FAILED")
        await v.go("/queue?status=FAILED")
        row = row_with(page, text)
        await row.get_by_role("button", name="Retry").click()
        await expect(page.get_by_text("Trying the failed accounts again")).to_be_visible()
        await expect(rows_with(page, text)).to_have_count(0)
        await tab(page, "Publishing").click()
        await expect(row.get_by_text(why)).to_be_visible(timeout=40_000)
        await expect(row.get_by_text("Publishing", exact=True)).to_be_visible()
        await expect(messages(v, text)).to_contain_text("Cue tries again in a few minutes", timeout=40_000)
        await row_with(other.page, text).get_by_role("button", name="Retry").click()
        await expect(other.page.get_by_text("Only posts that failed can be tried again")).to_be_visible()
        await the_publisher_comes_by_twice()
        await expect(row.get_by_text("Failed", exact=True)).to_be_visible(timeout=40_000)

        # And from the calendar. The post's panel says it all there, and a message would lie on its buttons:
        # the one from before goes when the panel opens, and none comes while it's open.
        await page.get_by_role("link", name="Calendar", exact=True).click()
        await page.get_by_role("button", name=text).first.click()
        panel = page.get_by_role("dialog")
        await expect(panel.get_by_text(why)).to_be_visible()
        await expect(messages(v, text)).to_have_count(0, timeout=3_000)
        await panel.get_by_role("button", name="Retry").click()
        await expect(panel.get_by_text(why)).to_have_count(0)
        await expect(panel.get_by_role("button", name="Retry")).to_have_count(0)
        await expect(panel.get_by_text(why)).to_be_visible(timeout=40_000)
        await asyncio.sleep(1)
        await expect(messages(v, text)).to_have_count(0, timeout=1)

        # Failed for good, it comes into the drawer by itself.
        await page.keyboard.press("Escape")
        await page.get_by_role("button", name="Unscheduled").click()
        drawer = page.get_by_role("complementary", name="Unscheduled")
        await expect(drawer.get_by_text("Waiting for approval")).to_be_visible()
        await expect(drawer.get_by_text(text)).to_have_count(0)
        await the_publisher_comes_by_twice()
        await expect(drawer.get_by_text(text)).to_be_visible(timeout=40_000)

        # Tried again on the screen where it failed. That screen knows it before it has asked how the post stands.
        await drawer.get_by_text(text).click()
        answers = await hold(page, re.compile(r"/api/posts/status\?"), "GET")
        await panel.get_by_role("button", name="Retry").click()
        await expect(page.get_by_text("Trying the failed accounts again")).to_be_visible()
        await asyncio.sleep(1)
        await expect(panel.get_by_role("button", name="Retry")).to_have_count(0)
        answers.set()

        # A colleague deletes it meanwhile: it's gone here too, and the calendar's keys work again.
        await row_with(other.page, text).get_by_role("button", name="Delete post").click()
        question = other.page.get_by_role("dialog")
        await expect(question).to_contain_text(text)
        await question.get_by_role("button", name="Delete post").click()
        await expect(panel).to_have_count(0, timeout=40_000)
        await expect(page.get_by_role("main").get_by_text(text)).to_have_count(0)
        await page.keyboard.press("m")
        await page.wait_for_url("**view=month**")
        v.assert_no_problems()


async def what_left_the_calendar_stays_closed(browser, states):
    async with Visitor(browser, states[MANAGER]) as v:
        page = v.page
        await v.go("/calendar")
        post, panel = page.get_by_role("main").get_by_role("button", name="Harvest week").first, page.get_by_role("dialog")
        await expect(post).to_be_visible()
        await page.keyboard.press("ArrowRight")  # the next week
        await expect(post).to_have_count(0)
        await page.keyboard.press("ArrowLeft")
        await post.click()
        await expect(panel).to_contain_text("Harvest week")
        await page.go_back()  # to the next week, where this post isn't
        await expect(panel).to_have_count(0)
        await page.go_forward()
        await expect(post).to_be_visible()
        await asyncio.sleep(0.5)
        await expect(panel).to_have_count(0, timeout=1)
        v.assert_no_problems()


async def one_that_waits_for_approval(browser, states):
    text = "Browser check: read this first"
    async with Visitor(browser, states[OWNER]) as v:
        await write(v, text)
        await v.page.get_by_role("radio", name="Approve first").click()
        await v.page.get_by_role("button", name="Post now").click()
        await v.page.wait_for_url("**/queue")
        await expect(v.page.get_by_text("Saved. It goes out once it's approved.")).to_be_visible()
        await expect(row_with(v.page, text).get_by_text("In review", exact=True)).to_be_visible()
        v.assert_no_problems()


async def how_a_post_stands_is_private(browser, states):
    async with Visitor(browser, states[BAKER]) as v, Visitor(browser, states[MANAGER]) as stranger, Visitor(browser) as nobody:
        queue = await (await v.context.request.get(BASE + "/queue")).text()
        post = re.search(r'\\"id\\":\\"([\w-]+)\\",\\"body\\":\\"Bread of the day', queue)[1]

        async def told(who):
            answer = await who.context.request.get(f"{BASE}/api/posts/status?ids={post}")
            return answer.status, len((await answer.json()).get("posts", []))

        assert (told_all := [await told(who) for who in (v, stranger, nobody)]) == [(200, 1), (200, 0), (401, 0)], told_all


# --------------------------------------------- a Queue with more than it loads

async def hold(page, pattern, method):
    """Keeps the page's requests waiting until the event it returns is set."""
    released = asyncio.Event()

    async def wait(route):
        if route.request.method == method:
            await released.wait()
        await route.continue_()

    await page.route(pattern, wait)
    return released


def tab(page, name):
    return page.get_by_role("tab", name=name)


async def more_published_posts(browser, states):
    def showing(page, words):
        return page.get_by_text(f"Showing {words} published posts")

    async with Visitor(browser, states[BAKER]) as v:
        page = v.page
        assert "122 posts" in (await v.open("/queue")).lower()
        await expect(tab(page, "Published")).to_have_text("Published120")
        await tab(page, "Published").click()
        await expect(showing(page, "50 of 120")).to_be_visible()
        more = page.get_by_role("button", name="Show more")
        await more.scroll_into_view_if_needed()
        last = row_with(page, "Bread of the day 50")
        before = await last.bounding_box()
        await more.press("Enter")
        await expect(showing(page, "100 of 120")).to_be_visible()
        await expect(more).to_be_focused()
        after = await last.bounding_box()
        assert abs(after["y"] - before["y"]) < 5, f"Show more moved the page: {before} to {after}"
        await expect(tab(page, "Published")).to_have_attribute("aria-selected", "true")

        # Deleting one moves the numbers before the server has answered, and the list stays as long.
        answer = await hold(page, "**/queue?*", "POST")
        await row_with(page, "Bread of the day 60").get_by_role("button", name="Delete post").click()
        await page.get_by_role("dialog").get_by_role("button", name="Delete post").click()
        await expect(tab(page, "Published")).to_have_text("Published119")
        await expect(showing(page, "99 of 119")).to_be_visible()
        await expect(more).to_be_disabled()  # going to another page would drop the answer
        answer.set()
        await expect(showing(page, "100 of 119")).to_be_visible()
        await expect(tab(page, "All")).to_have_text("All121")
        await more.click()
        await expect(page.get_by_role("status").get_by_text("Showing all 119 published posts")).to_be_visible()
        await expect(more).to_have_count(0)
        v.assert_no_problems()

    async with Visitor(browser, states[BAKER]) as v:
        page = v.page
        await v.go("/queue?status=FAILED")
        await expect(tab(page, "Failed")).to_have_attribute("aria-selected", "true")
        await tab(page, "Published").click()
        await page.get_by_role("button", name="Show more").click()
        await expect(showing(page, "100 of 119")).to_be_visible()
        await expect(page.get_by_role("main").get_by_role("button", name="Delete post")).to_have_count(100)
        await expect(tab(page, "Published")).to_have_attribute("aria-selected", "true")
        await tab(page, "Failed").click()
        await expect(page.get_by_text("Showing ")).to_have_count(0)
        answer = await hold(page, "**/queue?*", "POST")
        await row_with(page, "Burnt bread").get_by_role("button", name="Retry").click()
        await expect(tab(page, "Publishing")).to_have_text("Publishing1")
        await expect(tab(page, "Failed")).to_have_text("Failed0")
        answer.set()
        await expect(tab(page, "Published")).to_have_text("Published120")
        v.assert_no_problems()


async def an_old_post_is_found(browser, states):
    tart = "The first marmalade tart"
    async with Visitor(browser, states[BAKER]) as v:
        page = v.page
        await v.open("/queue?status=draft&status=failed&published=lots&q=%00")
        box = page.get_by_label("Search posts or clients")
        await expect(page.get_by_text(tart)).to_have_count(0)
        answer = await hold(page, "**/queue?*q=marm*", "GET")
        await box.fill("marmalade")
        await expect(page.get_by_text("Searching older posts…")).to_be_visible()
        await expect(page.get_by_text("No match for")).to_have_count(0)
        answer.set()
        await expect(row_with(page, tart)).to_be_visible()
        await expect(page.get_by_text("Searching older posts…")).to_have_count(0)
        await expect(box).to_be_focused()
        await box.fill("no such bread")
        await expect(page.get_by_text("No match for")).to_be_visible()
        await box.fill("bread of the day")
        await expect(page.get_by_text("Showing 50 of 11")).to_be_visible()
        await page.get_by_role("button", name="Show more").click()
        await expect(page.get_by_text("Showing 100 of 11")).to_be_visible()

        # While an action runs the search waits, or the page would forget what the action did.
        await box.fill("still a draft")
        await page.wait_for_url("**q=still**")
        answer = await hold(page, "**/queue?*", "POST")
        await row_with(page, "Rye bread").get_by_role("button", name="Send for approval").click()
        asked = []
        page.on("request", lambda r: "marmalade" in r.url and asked.append(r.url))
        await box.fill("marmalade")
        await expect(page.get_by_text("Older posts are searched when the last change is done.")).to_be_visible()
        await page.wait_for_timeout(1000)
        assert not asked, "the search didn't wait for the action"
        answer.set()
        await expect(row_with(page, tart)).to_be_visible()
        await box.fill("rye")
        await expect(row_with(page, "Rye bread").get_by_text("In review")).to_be_visible()

        await page.wait_for_url("**q=rye**")
        await box.fill("marmalade")
        await page.wait_for_url("**q=marmalade**")
        await page.reload()
        await expect(box).to_have_value("marmalade")
        await expect(row_with(page, tart)).to_be_visible()
        v.assert_no_problems()


async def the_list_stays_where_it_is(browser, states):
    async def note_on_the_last(page):
        """Leaves a note on the last post shown, takes it away again, and checks that the list didn't move."""
        row = page.get_by_role("listitem").filter(has=page.get_by_role("button", name="Delete post")).last
        await row.get_by_role("button", name="Toggle comments").click()
        note = row.get_by_label("Add a note")
        await note.fill("Browser check: a note")
        await note.scroll_into_view_if_needed()
        before = await row.bounding_box()
        assert await page.evaluate("() => document.querySelector('#app-panel').scrollTop") > 100, "there was nothing to scroll"
        await note.press("Enter")
        saved = row.get_by_role("button", name="Delete comment")
        await expect(saved).to_be_visible()
        after = await row.bounding_box()
        assert abs(after["y"] - before["y"]) < 5, f"the note moved the page: {before} to {after}"
        await saved.click()
        await expect(row.get_by_text("Browser check: a note")).to_have_count(0)

    # Everything is loaded: the list finds them itself.
    async with Visitor(browser, states[MANAGER]) as v:
        await v.go("/queue")
        asked = []
        # Only that: the list may load itself again when another check deletes a post that is going out.
        v.page.on("request", lambda r: "q=kiln" in r.url and asked.append(r.url))
        await v.page.get_by_label("Search posts or clients").fill("kiln")
        await expect(row_with(v.page, "Sunmeadow Organics")).to_have_count(0)
        await v.page.wait_for_timeout(1000)
        await note_on_the_last(v.page)
        assert not asked, f"it asked for {asked}"
        v.assert_no_problems()

    # The server was asked.
    async with Visitor(browser, states[BAKER]) as v:
        await v.go("/queue")
        await v.page.get_by_label("Search posts or clients").fill("bread of the day 1")
        await v.page.wait_for_url("**q=bread**")
        await note_on_the_last(v.page)
        v.assert_no_problems()


async def a_search_waits_for_the_connection(browser, states):
    async with Visitor(browser, states[BAKER]) as v:
        page = v.page
        await v.go("/queue")
        row = row_with(page, "Rye bread")
        await row.get_by_role("button", name="Toggle comments").click()
        note = row.get_by_label("Add a note")
        await note.fill("Half a no")
        await v.context.set_offline(True)
        box = page.get_by_label("Search posts or clients")
        await box.fill("marmalade")
        await expect(page.get_by_text("You're offline. Older posts are searched once you're connected again.")).to_be_visible()
        await page.wait_for_timeout(1000)
        await box.fill("")
        await expect(page.get_by_text(re.compile(r"^Showing 50 of \d+ published posts\. You're offline\.$"))).to_be_visible()
        await expect(page.get_by_role("button", name="Show more")).to_be_disabled()
        await box.fill("marmalade")
        await v.context.set_offline(False)
        v.problems.clear()  # what the browser couldn't load meanwhile
        await expect(row_with(page, "The first marmalade tart")).to_be_visible()
        await box.fill("")
        await expect(note).to_have_value("Half a no")
        v.assert_no_problems()


async def an_admin_looks_in(browser, states):
    async with Visitor(browser, states[OWNER]) as v:
        page = v.page
        await v.go("/admin/workspaces/queue-demo")
        await page.get_by_role("button", name="View as admin").click()
        await page.get_by_role("dialog").get_by_role("button", name="Open read-only view").click()
        await page.wait_for_url("**/dashboard")
        await v.go("/queue")
        await expect(page.get_by_text("as its admin, read-only.")).to_be_visible()
        await page.get_by_role("button", name="Show more").click()
        await expect(page.get_by_text("Showing 100 of ")).to_be_visible()
        v.assert_no_problems()


# ----------------------------------------------------------------- automations

async def a_post_that_left_instagram(browser, states):
    """The automation that watches it says so after half an hour, and goes on by itself once the post is back."""
    async with Visitor(browser, states[BAKER]) as v, Visitor(browser, states[OWNER]) as admin:
        page = v.page
        cards = page.get_by_role("article")
        gone = "a post Instagram can't find"

        async def shown(name, post, advice="or edit it and pick another post."):
            """This automation's card names its post, and links to it or says that it is gone and what to do."""
            card = cards.filter(has=page.get_by_role("heading", name=name))
            if post is None:
                await expect(card).to_contain_text(f"{gone}: “{name}, comment BREAD”")
                await expect(card).to_contain_text(advice)
            else:
                await expect(card).not_to_contain_text(gone)
                await expect(card).to_contain_text(f"{name}, comment BREAD")
            links = await card.get_by_role("link").evaluate_all("(all) => all.map((a) => a.href)")
            assert links == ([] if post is None else [f"https://www.instagram.com/p/{post}/"]), f"{name} links to {links}"

        await v.open("/automations")
        await shown("Sourdough class", None)
        await shown("Newest loaf", None, "or edit it, choose “One post” and pick another post.")
        await shown("Opening hours", None)
        await shown("Rye course", "gone-just-now")  # for six minutes: too soon to tell
        # What the card says to do. This post was scheduled in Cue: now that it's out, it is one of Instagram's.
        await page.get_by_role("button", name="Sourdough class", exact=True).click()
        editor = page.get_by_role("dialog")
        await expect(editor.get_by_role("button", name="Already on Instagram", pressed=True)).to_be_visible()
        await expect(editor.get_by_role("button", name="Choose a different post")).to_be_visible()
        await editor.get_by_role("button", name="Cancel").click()
        await expect(editor).to_have_count(0)

        filters = page.get_by_role("navigation", name="Show automations")
        await filters.get_by_role("button", name="Needs attention").click()
        await expect(cards).to_have_count(3)

        # Opening hours is back: its card says so as soon as it is asked for.
        await page.get_by_role("button", name="Check @lakesidebakery's comments now").click()
        told = messages(v, "Instagram can't find the posts of")
        await expect(told).to_contain_text("They may be deleted or archived.")
        for name in ("Sourdough class", "Newest loaf", "Rye course"):
            await expect(told).to_contain_text(f"“{name}”")
        await expect(told).not_to_contain_text("Opening hours")
        await expect(cards).to_have_count(2)
        await filters.get_by_role("button", name="All").click()
        await shown("Opening hours", "here-again")
        await shown("Sourdough class", None)
        # Started from one card, only that card's post counts.
        for name, words in (("Sourdough class", "Instagram can't find this automation's post."), ("Opening hours", "Checked 1 comment. No new matches.")):
            await page.get_by_role("button", name=f"Actions for {name}").click()
            await page.get_by_role("menuitem", name="Check comments now").click()
            await expect(messages(v, words)).to_be_visible()
        v.assert_no_problems()

        # The job counts them apart from what went wrong. Instagram has no stand-in for the demo workspace, so its accounts fail.
        answer = await v.context.request.post(BASE + "/api/cron/automations", headers={"Authorization": "Bearer test-cron"})
        job = await answer.json()
        assert job["missingPosts"] == 3 and job["errors"] == len(job["problems"]) > 0, f"the job answered {job}"
        assert not [p for p in job["problems"] if "lakeside" in p], f"a post that is gone is an error: {job['problems']}"
        for path in ("/admin/system", "/admin/platform"):
            words = f"3 missing posts · problems: {' · '.join(job['problems'])}"
            assert words in await admin.open(path), f"{path} doesn't show “{words}”"
        admin.assert_no_problems()


def all_checks():
    for path in PUBLIC_PAGES:
        yield f"public {path}", public_page(path)
    for path in APP_PAGES + ADMIN_PAGES:
        yield f"page {path}", signed_in_page(path)
    yield "strangers are kept out", strangers_are_kept_out
    yield "signing in, staying in, signing out", signing_in
    yield "signing out when the sign-in server is down", signing_out_when_the_sign_in_server_is_down
    yield "while the sign-in server is down", while_the_sign_in_server_is_down
    yield "signing in when no code can be sent", no_code_right_now
    yield "sign-in messages on a small phone", messages_leave_room_on_a_small_phone
    yield "a new person starts with onboarding", a_new_person_starts_with_onboarding
    yield "the admin panel is for admins", the_admin_panel_is_for_admins
    yield "response times on the System page", response_times
    yield "the log is one JSON object per line", the_log_is_json
    yield "connecting accounts asks for the reviewed permissions", connecting_accounts
    yield "connecting a LinkedIn Page, twice", connecting_a_linkedin_page
    yield "choices are remembered", choices_are_remembered
    yield "compose: draft, schedule, delete", drafts_and_schedules
    yield "compose: post now", post_now
    yield "compose: a refused post says why", a_refused_post_says_why
    yield "compose: one that waits for approval", one_that_waits_for_approval
    yield "how a post stands is private", how_a_post_stands_is_private
    yield "calendar: a post that left it stays closed", what_left_the_calendar_stays_closed
    yield "queue: more published posts when asked", more_published_posts
    yield "queue: a search finds an old post", an_old_post_is_found
    yield "queue: the list stays where it is", the_list_stays_where_it_is
    yield "queue: a search waits for the connection", a_search_waits_for_the_connection
    yield "queue: an admin looking in can see more too", an_admin_looks_in
    yield "automations: a post that left Instagram", a_post_that_left_instagram


async def main():
    wanted = sys.argv[1:]
    checks = [(n, c) for n, c in all_checks() if not wanted or any(w in n for w in wanted)]
    if not checks:
        sys.exit(f"No check has {' or '.join(wanted)} in its name.")
    # The ones with several steps first, so the run ends sooner.
    checks.sort(key=lambda c: c[0].startswith(("public", "page")))
    failed = 0
    async with async_playwright() as p:
        browser = await p.chromium.launch(args=[ONLY_THIS_MACHINE])
        states = {}
        for email in (OWNER, MANAGER, BAKER):
            async with Visitor(browser) as v:
                await sign_in(v, email)
                await v.page.wait_for_url("**/dashboard")
                states[email] = await v.context.storage_state()

        room = asyncio.Semaphore(AT_ONCE)

        async def run(name, check):
            nonlocal failed
            async with room:
                started = time.time()
                try:
                    async with asyncio.timeout(CHECK_TIMEOUT_S):
                        await check(browser, states)
                    print(f"ok    {name}  ({time.time() - started:.1f} s)")
                except Exception as e:
                    failed += 1
                    reason = " ".join(str(e).split())[:1500] or type(e).__name__
                    print(f"FAIL  {name}: {reason}")

        await asyncio.gather(*(
            asyncio.create_task(run(n, c), name=re.sub(r"[^a-z0-9]+", "-", n.lower()).strip("-")) for n, c in checks
        ))
        await browser.close()
    sys.exit(1 if failed else 0)


asyncio.run(main())
