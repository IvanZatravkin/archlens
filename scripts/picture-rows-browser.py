#!/usr/bin/env python3
"""Render captured source with the Rust CLI and inspect the resulting offline pages.

Pass the archlens binary, a fresh output directory and optionally the second
author's fixture directory or its parent (with second-author/). Both have
source/, art/ and report.yaml. Requires Playwright.
"""
import argparse
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

from playwright.sync_api import sync_playwright

EXAMPLE = Path(__file__).resolve().parents[1] / "examples/authoring/lighthouse"
LIGHTHOUSE = (
    ("bloom.js:4", "bloom.js:44-150"),
    ("bloom.js:5", "bloom.js:12-24"),
    ("bloom.js:6", "bloom.js:26-33"),
    ("bloom.js:7", "bloom.js:35-42"),
    ("bloom.js:8", "bloom.js:26-33"),
    ("bloom.js:6-7", "bloom.js:26-33", "bloom.js:35-42"),
)
FLAT = (
    ("layout.rs:75", "layout.rs:54-75", "sizing.rs:15-20"),
    ("layout.rs:36", "frames.rs:502-523"),
    ("layout.rs:37", "boxes.rs:189-201"),
    ("layout.rs:38", "routes.rs:551-562"),
    ("layout.rs:39-41", "place.rs:320-330"),
)


def render(cli, fixture, report, out, check=False):
    source = fixture / "source"
    with tempfile.TemporaryDirectory(
        prefix="archlens-picture-rows-review-", dir="/tmp"
    ) as temporary:
        review = Path(temporary) / "review"
        subprocess.run([cli, "review", "--base-dir", source, "--head-dir", source,
                        "--out", review, "--no-html"], check=True)
        mode = ["check", "--render"] if check else ["render"]
        subprocess.run([cli, "report", *mode, "--review", review, "--no-cache",
                        "--report", report, "--art", fixture / "art", "--out", out],
                       check=True)
    return (out / "report.html").as_uri()


def open_source(page, i):
    button = page.locator(".illustration button").nth(i)
    button.focus()
    page.keyboard.press("Enter")
    panel = page.locator("aside .pn:visible")
    assert panel.count() == 1
    assert panel.get_attribute("id") == "p-" + button.get_attribute("data-open")
    return panel


def close_source(page):
    page.keyboard.press("Escape")
    assert not page.locator("aside").is_visible()


def source_links(panel):
    texts = panel.locator(":scope > .sn > .sh > .mono").all_inner_texts()
    links = []
    for text in texts:
        match = re.fullmatch(r"(\S+)\s+@(head|base)(?:\s+.*)?", " ".join(text.split()))
        assert match is not None, f"unrecognized source heading: {text!r}"
        links.append((match.group(1), match.group(2)))
    return links


def check_source_links(page, ranges):
    for i, headings in enumerate(ranges):
        panel = open_source(page, i)
        assert source_links(panel) == [(heading, "head") for heading in headings]
        close_source(page)


def columns(page, selector):
    return page.locator(selector).evaluate(
        "e => getComputedStyle(e).gridTemplateColumns.split(' ').length")


def fit(page):
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert page.locator(".illustration figure").evaluate_all("""frames => frames.every(frame => {
        const image = frame.querySelector('.view').getBoundingClientRect();
        const code = frame.querySelector('.source').getBoundingClientRect();
        return image.width > 0 && image.height > 0 && Math.abs(code.top - image.bottom - 9) < 2;
    })""")


def capture(page, url, output, expected, source_ranges, prefix=""):
    for name, width, theme in [("light", 1400, "light"), ("dark", 1400, "dark"), ("phone", 390, "light")]:
        page.set_viewport_size({"width": width, "height": 820})
        page.emulate_media(color_scheme=theme)
        page.goto(url)
        page.evaluate("Promise.all(Array.from(document.images, image => image.decode()))")
        frames = page.locator(".illustration figure")
        assert frames.count() == page.locator(".illustration button").count() == expected
        assert page.locator(".illustration code").count() == expected
        fit(page)
        page.mouse.move(1, 1)
        page.screenshot(path=output / f"{prefix}{name}.png", full_page=True)
        if prefix:
            assert columns(page, ".n1 .layout") == (1 if width == 390 else 2)
            assert frames.first.locator(".view").evaluate("e => e.offsetWidth > e.offsetHeight * 4")
            check_source_links(page, source_ranges)
            continue
        assert frames.locator("b").all_inner_texts() == ["1", "2", "3", "4"]
        assert columns(page, ".n4 .strip") == (1 if width == 390 else 4)
        assert columns(page, ".n2 .layout") == (1 if width == 390 else 2)
        assert frames.nth(3).locator("code").inner_text() == "const glow = add(sea, fog)"
        assert frames.nth(5).locator("code").inner_text().splitlines() == [
            "const fog = blur(lit, 24, 3)", "const glow = add(sea, fog)"]
        check_source_links(page, source_ranges)
    panel = open_source(page, 0)
    assert panel.locator(".sn").nth(1).evaluate("""el => {
        el.scrollLeft = 40;
        return el.scrollLeft > 0 && el.getBoundingClientRect().right <= innerWidth;
    }""")
    fit(page)
    close_source(page)


def reflow(page, cli, output):
    # Exercise real three- and four-frame rows with notes through check --render.
    original = (EXAMPLE / "lighthouse.report.yaml").read_text()
    start, rest = original.split("    - steps:", 1)
    steps, closeup = rest.split("    - title: The railing up close", 1)
    notes = "      notes:" + closeup.split("      notes:", 1)[1]
    three = steps.split("        - title: Add the glow", 1)[0]
    report = output / "notes.yaml"
    report.write_text(start + "    - steps:" + steps + notes + "\n    - steps:" + three + notes)
    page.set_viewport_size({"width": 1400, "height": 820})
    page.goto(render(cli, EXAMPLE, report, output / "notes", check=True))
    assert columns(page, ".n4 .layout") == 1 and columns(page, ".n3 .layout") == 2
    assert columns(page, ".n3 .strip") == 3
    open_source(page, 0)
    assert columns(page, ".n3 .layout") == 1 and columns(page, ".n3 .strip") == 1
    assert columns(page, ".n4 .strip") == 2
    fit(page)
    close_source(page)


def second_fixture(path):
    nested = path / "second-author"
    return nested if (nested / "report.yaml").is_file() else path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("second", nargs="?", type=Path)
    args = parser.parse_args()
    cli, out = args.binary.resolve(), args.output.resolve()
    out.mkdir(parents=True, exist_ok=True)
    url = render(cli, EXAMPLE, EXAMPLE / "lighthouse.report.yaml", out / "lighthouse")
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=shutil.which("google-chrome"),
                                             args=["--disable-background-networking"])
        page = browser.new_page()
        capture(page, url, out, 6, LIGHTHOUSE)
        reflow(page, cli, out)
        if args.second:
            fixture = second_fixture(args.second)
            url = render(cli, fixture, fixture / "report.yaml", out / "flat")
            capture(page, url, out, 5, FLAT, "flat-")
        browser.close()


if __name__ == "__main__":
    main()
