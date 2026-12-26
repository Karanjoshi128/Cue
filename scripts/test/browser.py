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
from urllib.parse import parse_qs, urlparse

from playwright.async_api import async_playwright, expect

BASE = os.environ["CUE_TEST_APP_URL"]
if urlparse(BASE).hostname != "localhost":
    sys.exit("These checks are only for a Cue on this machine.")
CODE = os.environ["CUE_TEST_CODE"]
OUT = Path(os.environ["CUE_TEST_OUT"])

OWNER = "maya@northwind.example"  # also a platform admin, see run-browser-tests.mjs
MANAGER = "sam@northwind.example"
SESSION_COOKIE = "sb-localhost-auth-token"
SCREENS = {"computer": {"width": 1440, "height": 900}, "phone": {"width": 390, "height": 844}}
# More at once is slower: every page is drawn by the processor.
AT_ONCE = max(2, min(4, (os.cpu_count() or 4) // 4))
CHECK_TIMEOUT_S = 120
# No other address can be found, not even after a redirect.
ONLY_THIS_MACHINE = "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost"
expect.set_options(timeout=15_000)

FAULTS = ("We missed a cue", "Application error", "Internal Server Error", "This page couldn’t load")

# The first thing that sticks out at the right of the screen, or null.
STICKS_OUT = """() => {
  if (document.documentElement.scrollWidth <= innerWidth) return null;
  const all = [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1);
  const e = all.at(-1) ?? document.body;
  return `${document.documentElement.scrollWidth - innerWidth}px: <${e.tagName.toLowerCase()} class="${e.className}">`;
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

    async def open(self, path, status=200):
        """Goes to a page and checks that it is whole: no error, a heading, and room for it on a computer and a phone."""
        self.problems.clear()
        response = await self.page.goto(BASE + path)
        assert response.status == status, f"{path} answered {response.status}"
        await expect(self.page.locator("h1").first).to_be_visible()
        await self.page.wait_for_load_state("networkidle")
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

    async def set_session(self, session):
        value = "base64-" + base64.urlsafe_b64encode(json.dumps(session).encode()).decode().rstrip("=")
        await self.context.clear_cookies()
        await self.context.add_cookies([{"name": SESSION_COOKIE, "value": value, "url": BASE}])


async def sign_in(visitor, email, code=CODE):
    page = visitor.page
    await page.goto(BASE + "/login")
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


# ------------------------------------------------------------------ signing in

async def signing_in(browser, _states):
    async with Visitor(browser) as v:
        await sign_in(v, MANAGER, code="111111")
        await expect(v.page.get_by_text(re.compile("expired|invalid|wrong", re.I)).first).to_be_visible()
        assert not await v.session(), "a wrong code signed someone in"
        await v.page.get_by_label("Sign-in code").fill(CODE)
        await v.page.get_by_role("button", name="Verify and sign in").click()
        await v.page.wait_for_url("**/dashboard")
        await expect(v.page.locator("h1").first).to_be_visible()

        # An hour later: the next page view renews the session.
        before = await v.session()
        await v.set_session({**before, "expires_at": int(time.time()) - 60})
        await v.open("/queue")
        after = await v.session()
        assert after["refresh_token"] != before["refresh_token"], "an old session wasn't renewed"
        assert after["expires_at"] > time.time(), "the renewed session has already expired"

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


async def a_new_person_starts_with_onboarding(browser, _states):
    async with Visitor(browser) as v:
        await sign_in(v, "newcomer@example.com")
        await v.page.wait_for_url("**/onboarding")
        await expect(v.page.locator("h1").first).to_be_visible()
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
        for path in ("/admin", "/admin/users", "/admin/system"):
            await v.open(path, status=404)


# What each Connect button asks for. The reviews at Meta, Google and LinkedIn
# cover exactly this, so a change here has to be on purpose.
CONNECT = {
    "instagram": ("www.instagram.com", "scope=instagram_business_basic,instagram_business_content_publish"),
    "linkedin": ("www.linkedin.com", "scope=openid profile email w_member_social"),
    "youtube": ("accounts.google.com", "scope=https://www.googleapis.com/auth/youtube.upload openid email profile"),
}


async def connecting_accounts(browser, states):
    async with Visitor(browser, states[OWNER]) as v:
        await v.open("/clients")
        for name in NETWORKS:
            await expect(v.page.get_by_label(re.compile(f"^Connect {name}.* for Sunmeadow Organics$"))).to_be_visible()
        async with v.page.expect_request(re.compile("/api/oauth/youtube/start")) as sent:
            await v.page.get_by_label("Connect YouTube for Sunmeadow Organics").click(no_wait_after=True)
        client = parse_qs(urlparse((await sent.value).url).query)["clientId"][0]
        for name, (host, scope) in CONNECT.items():
            answer = await v.context.request.get(f"{BASE}/api/oauth/{name}/start?clientId={client}", max_redirects=0)
            to = urlparse(answer.headers["location"])
            asked = parse_qs(to.query)
            assert to.hostname == host, f"connecting {name} goes to {to.hostname}"
            assert f"scope={asked['scope'][0]}" == scope, f"connecting {name} asks for {asked['scope'][0]}"
            assert asked["redirect_uri"][0] == f"{BASE}/api/oauth/{name}/callback"


# --------------------------------------------------------------------- posting

async def write(page, text, client="Sunmeadow Organics", account="LinkedIn"):
    await page.goto(BASE + "/composer")
    await page.get_by_role("combobox").first.click()
    await page.get_by_role("option", name=client).click()
    await page.get_by_role("button", name=re.compile(f"{client} {account}")).click()
    await page.get_by_label("Caption", exact=True).fill(text)


def row_with(page, text):
    return page.get_by_role("listitem").filter(has_text=text).first


async def drafts_and_schedules(browser, states):
    text = "Browser check: a draft"
    async with Visitor(browser, states[OWNER]) as v:
        page = v.page
        await write(page, text)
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
        await page.goto(BASE + "/queue")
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
    text = "Browser check: post it now"
    async with Visitor(browser, states[OWNER]) as v:
        await write(v.page, text)
        await v.page.get_by_role("button", name="Post now").click()
        await v.page.wait_for_url("**/calendar")
        await v.page.goto(BASE + "/queue")
        row = row_with(v.page, text)
        await expect(row.get_by_text("Published", exact=True)).to_be_visible()
        link = await row.get_by_role("link", name="View").get_attribute("href")
        assert link.startswith("https://www.linkedin.com/feed/update/urn:li:share:"), link
        v.assert_no_problems()


async def a_refused_post_says_why(browser, states):
    text = "Browser check: [refused] by the platform"
    async with Visitor(browser, states[OWNER]) as v:
        await write(v.page, text)
        await v.page.get_by_role("button", name="Post now").click()
        await v.page.wait_for_url("**/calendar")
        await v.page.goto(BASE + "/queue")
        await expect(row_with(v.page, text).get_by_text("Turned down by the stand-in")).to_be_visible()
        v.assert_no_problems()


def all_checks():
    for path in PUBLIC_PAGES:
        yield f"public {path}", public_page(path)
    for path in APP_PAGES + ADMIN_PAGES:
        yield f"page {path}", signed_in_page(path)
    yield "strangers are kept out", strangers_are_kept_out
    yield "signing in, staying in, signing out", signing_in
    yield "a new person starts with onboarding", a_new_person_starts_with_onboarding
    yield "the admin panel is for admins", the_admin_panel_is_for_admins
    yield "connecting accounts asks for the reviewed permissions", connecting_accounts
    yield "compose: draft, schedule, delete", drafts_and_schedules
    yield "compose: post now", post_now
    yield "compose: a refused post says why", a_refused_post_says_why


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
        for email in (OWNER, MANAGER):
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
                    await asyncio.wait_for(check(browser, states), CHECK_TIMEOUT_S)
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
