"""Offline dashboard smoke test. Python Playwright and Chromium are required."""
from datetime import datetime, timedelta, timezone
from pathlib import Path
from shutil import which
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import sync_playwright, expect


ROOT = Path(__file__).resolve().parents[1] / "dashboard"
KST = timezone(timedelta(hours=9))


def check(browser, width):
    page = browser.new_page(viewport={"width": width, "height": 900},
                            timezone_id="Asia/Seoul" if width!=360 else "America/Los_Angeles",
                            color_scheme="dark" if width in (360, 768) else "light")
    errors, ranges = [], []
    page.on("pageerror", lambda err: errors.append(str(err)))
    now = datetime(2026,12,27,21,20,0,tzinfo=KST)
    page.clock.set_fixed_time(now)
    ts = lambda m: (now - timedelta(minutes=m)).isoformat()
    hour = now.strftime("%Y-%m-%dT%H")
    hours = [dict(hour=(now+timedelta(hours=i)).strftime("%Y-%m-%dT%H"),
                  tempC=-8.4, rain=0, pop=20, sky=1, pty=3 if i==2 else 0) for i in range(13)]
    latest = dict(temperature_c=-8.25, humidity_pct=51.24, lux=0, pressure_hpa=1019.7,
                  uv_raw=0, uv_mv=142, rain_raw=4095, received_at=ts(0), uptime_s=3500,
                  fw="0.3.1", rssi_dbm=-62)
    place = dict(mode="outdoor", since=ts(60), usable_from=ts(40))
    summary = dict(text="기상청 21시 수원 관측값은 **-8.2°C**예요. 내 센서는 -8.25°C, 습도 51.24%예요. **장갑**을 챙겨요.", published=ts(1), sensor=True)
    warning = dict(state="ready", checkedAt=ts(2), alerts=["한파주의보"])
    series = [{**latest, "rain_raw_min": 4095, "bucket_start": ts(m),
               "bucket_seconds": 120, "n": 2} for m in [36, 34, 6, 4]]
    fixtures = dict(dashboard_latest=[latest], dashboard_placement=place,
                    dashboard_brief=summary, dashboard_brief_history=[summary],
                    dashboard_outdoor_series=series)

    def route(req):
        url = urlparse(req.request.url)
        path = url.path
        if path.startswith("/rest/v1/rpc/"):
            fn = path.rsplit("/", 1)[1]
            if fn == "dashboard_outdoor_series":
                ranges.append(int(parse_qs(url.query)["p_hours"][0]))
            return req.fulfill(json=fixtures[fn], headers={"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*"})
        if path == "/api/sources":
            return req.fulfill(json=dict(met=hours, local=hours, kma=dict(state="ready", hour=hour, tempC=-8.2, sky=1, pty=0), warning=warning))
        if path == "/api/weather":
            if "kind=uv" in url.query:
                return req.fulfill(json=dict(hour=hour, analysis=None, forecast=None, model=0))
            if "history" in url.query:
                return req.fulfill(json=dict(period=hour[:7], history=[]))
            return req.fulfill(json=dict(hour=hour, rows=[dict(model="ecmwf_ifs025", tempC=-8.4, code=71, hours=hours)]))
        if url.hostname == "dashboard.test":
            file = ROOT / (path.lstrip("/") or "index.html")
            if file.is_file():
                return req.fulfill(path=str(file))
        errors.append("Unexpected request " + path)
        return req.abort()

    page.route("**/*", route)
    page.goto("https://dashboard.test/")
    expect(page.locator("#status")).to_contain_text("정상 수신")
    expect(page.locator("#wx-response b").last).to_have_text("장갑")
    expect(page.locator("#wx-response")).not_to_contain_text("관측값")
    expect(page.locator("#wx-alert")).to_contain_text("한파주의보")
    expect(page.locator("#wx-stamp")).to_contain_text("10분마다")
    expect(page.locator("#wx-diff")).to_be_visible()
    expect(page.locator("#wx-current-source")).to_contain_text("실외 센서 21:20")
    expect(page.locator("#weather-tab")).to_have_attribute("aria-selected","true")
    expect(page.locator("#measurements-panel")).to_be_hidden()
    expect(page.locator("#charts")).to_be_hidden()
    expect(page.locator("#weather-panel")).not_to_contain_text("UV")
    assert not ranges, ranges
    expect(page.locator(".hour-item")).to_have_count(12)
    expect(page.locator(".hour-symbol .sky-symbol")).to_have_count(12)
    expect(page.locator("#wx-hours > svg path")).to_have_attribute("vector-effect","non-scaling-stroke")
    expect(page.locator("#wx-hourly")).to_be_hidden()
    expect(page.locator("#wx-hourly-info")).to_contain_text("실외 센서")
    expect(page.locator(".hour-item").nth(2)).to_contain_text("내일 0시")
    if width<800:
        expect(page.locator("#wx-hour-nav")).to_be_visible()
        page.locator("#wx-next").click()
        page.wait_for_function("document.querySelector('#wx-hour-scroll').scrollLeft>30")
        page.locator("#wx-prev").click()
        page.wait_for_function("document.querySelector('#wx-hour-scroll').scrollLeft<2")
    else:
        expect(page.locator("#wx-hour-nav")).to_be_hidden()
    page.locator(".hour-item").nth(1).click()
    expect(page.locator("#wx-focus")).to_contain_text("23시 · 눈")
    page.keyboard.press("ArrowRight")
    expect(page.locator("#wx-focus")).to_contain_text("내일 0시")
    page.keyboard.press("End")
    expect(page.locator(".hour-item").last).to_be_focused()
    expect(page.locator(".hour-item").last).to_be_in_viewport(ratio=0.97)
    page.keyboard.press("Home")
    expect(page.locator(".hour-item").first).to_be_in_viewport(ratio=0.97)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
    expect(page.locator("#wx-bars .is-kma .wx-bar-badge")).to_have_text(hour[-2:]+"시 관측")
    expect(page.locator("#wx-bars .wx-bar-name").filter(has_text="유럽 IFS")).to_contain_text("눈")
    expect(page.locator("#wx-hourly tr")).to_have_count(12)
    estimate = page.locator("#wx-hourly tr:first-child td:nth-child(2)")
    expect(estimate).to_have_text("-8.3°C")
    expect(page.locator("#wx-hourly tr:first-child td:last-child")).to_have_text("20%")
    page.locator("#wx-table-toggle").click()
    expect(page.locator("#wx-hourly")).to_be_visible()
    expect(page.locator("#wx-by-source tr")).to_have_count(12)
    expect(page.locator("#wx-by-source tr:first-child td:nth-child(3)")).to_have_text("-8.4°C")
    page.locator("#weather-tab").focus()
    page.keyboard.press("ArrowRight")
    expect(page.locator("#measurements-tab")).to_be_focused()
    expect(page.locator("#measurements-panel")).to_be_visible()
    expect(page.locator("#weather-panel")).to_be_hidden()
    voltage=page.locator('.tile[data-key="uv_mv"]')
    raw=page.locator('.tile[data-key="uv_raw"] .value')
    expect(voltage.locator('.value')).to_have_text("142")
    expect(voltage.locator('.hint')).to_have_text("측정 하한 부근")
    expect(raw).to_have_text("0")
    expect(page.locator("#uv-delta")).to_have_count(0)
    expect(page.locator("#uv-title")).to_contain_text("수원 자외선지수")
    expect(page.locator(".uv-check dl dd")).to_have_count(2)
    expect(page.locator(".uv-check dl")).not_to_contain_text("mV")
    expect(page.locator("#measurements-panel")).not_to_contain_text("야간 기준")
    expect(page.locator("#uv-model")).to_have_text("0")
    expect(page.locator("#uv-kma")).to_have_text("—")
    expect(page.locator("#wx-month")).to_be_visible()
    expect(page.locator(".chart")).to_have_count(6)
    expect(page.locator('.chart[data-key="temperature_c"] path.line')).to_have_count(2)
    page.locator("#wx-past summary").click()
    expect(page.locator("#wx-past-list b").first).to_have_text("-8.2°C")
    expect(page.locator("#wx-past-list")).to_contain_text("내 센서는")
    expect(page.locator("#wx-past-list")).not_to_contain_text("한파주의보")
    page.locator("#table-view summary").click()
    expect(page.locator("#table tbody tr")).to_have_count(4)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
    place.update(mode="indoor", usable_from=None)
    latest.update(temperature_c=22.05)
    page.locator('button[data-hours="6"]').click()
    expect(page.locator(".title")).to_contain_text("실내 테스트 중")
    expect(page.locator("#wx-diff")).to_be_hidden()
    expect(page.locator("#hero-temp")).to_contain_text("22.1")
    expect(voltage.locator('.hint')).to_have_text("실외 측정 대기")
    expect(page.locator("#table")).not_to_contain_text("22.1")
    expect(estimate).to_have_text("—")
    expect(page.locator("#wx-current-source")).to_contain_text("기상청 21시 관측")
    expect(page.locator("#wx-current")).to_have_text("-8.2")
    expect(page.locator("#wx-hourly-info")).to_contain_text("중간값")
    place.update(mode="outdoor", usable_from=ts(-18))
    page.locator('button[data-hours="168"]').click()
    expect(page.locator(".title")).to_contain_text("20분")
    expect(estimate).to_have_text("—")
    expect(page.locator("#wx-diff")).to_be_hidden()
    assert ranges == [24, 6, 168], ranges
    warning.update(state="unavailable", alerts=[])
    page.reload()
    expect(page.locator("#measurements-panel")).to_be_visible()
    expect(page.locator('button[data-hours="168"]')).to_have_attribute("aria-checked","true")
    page.locator("#weather-tab").click()
    expect(page.locator("#wx-response")).to_contain_text("장갑")
    expect(page.locator("#wx-alert")).to_be_hidden()
    expect(page.locator("#wx-current")).to_have_text("-8.2")
    place.update(mode="outdoor", usable_from=ts(60))
    latest.update(received_at=ts(15))
    page.reload()
    expect(page.locator("#status")).to_contain_text("수신 끊김")
    expect(page.locator("#wx-current-source")).to_contain_text("기상청")
    expect(page.locator("#wx-current")).to_have_text("-8.2")
    expect(estimate).to_have_text("—")
    latest.update(received_at=ts(0),temperature_c=19.21,humidity_pct=14.52,uv_raw=23,uv_mv=161,lux=34655)
    page.reload()
    expect(page.locator("#wx-heat-note")).to_be_visible()
    expect(page.locator("#wx-current")).to_have_text("-8.2")
    expect(page.locator("#wx-third")).to_contain_text("hPa")
    expect(page.locator("#wx-hourly-info")).to_contain_text("중간값")
    expect(estimate).to_have_text("—")
    page.locator("#measurements-tab").click()
    expect(page.locator("#hero-temp")).to_have_text("19.2")
    expect(page.locator("#measurements-panel")).not_to_contain_text("+19 mV")
    expect(raw).to_have_text("23")
    expect(voltage.locator('.value')).to_have_text("161")
    expect(voltage.locator('.hint')).to_be_empty()
    expect(page.locator("#wx-heat-record")).to_be_visible()
    page.locator(".uv-check summary").click()
    expect(page.locator(".uv-check details")).to_contain_text("0V를 연결했을 때도 142mV")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
    page.locator("#weather-tab").click()
    if width==390:
        # No forecast at one hour must not turn into a false zero or bridge a gap.
        hours[5].update(tempC=None, pop=None, rain=None)
        page.reload()
        expect(page.locator(".hour-item").nth(4)).to_contain_text("—")
        expect(page.locator(".hour-item").nth(4).locator(".hour-dot")).to_be_hidden()
        assert page.locator("#wx-hours > svg path").get_attribute("d").count("M")==2
        for data in hours:
            data["tempC"]=None
        page.reload()
        expect(page.locator("#wx-focus")).to_contain_text("불러오지 못했어요")
        expect(page.locator("#wx-hour-scroll")).to_be_hidden()
        expect(page.locator("#wx-current")).to_have_text("-8.2")
    assert not errors, errors
    page.close()
    print(f"{width}px: OK")


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(executable_path=which("chromium"), headless=True)
        for viewport in [390, 1440, 360, 768, 320]:
            check(chromium, viewport)
        chromium.close()
