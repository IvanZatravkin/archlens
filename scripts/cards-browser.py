#!/usr/bin/env python3
"""Render the card fixture and check its source panels and responsive layout."""

import argparse
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

from playwright.sync_api import sync_playwright

EXAMPLE = Path(__file__).resolve().parents[1] / "examples/authoring/lighthouse"
REPORT = EXAMPLE / "cards.report.yaml"
SOURCE_RANGES = {
    0: ["bloom.js:4", "bloom.js:44-150"],
    4: ["breaker.js:4-6", "breaker.js:9-14", "breaker.js:16-25"],
}


def review_tree(cli, fixture, temporary):
    review = temporary / "review"
    subprocess.run(
        [
            str(cli),
            "review",
            "--base-dir",
            str(fixture / "source"),
            "--head-dir",
            str(fixture / "source"),
            "--out",
            str(review),
            "--no-html",
        ],
        check=True,
    )
    return review


def report_command(cli, review, report, output, art=None):
    command = [str(cli), "report", "render", "--review", str(review), "--no-cache",
               "--report", str(report)]
    if art is not None:
        command.extend(("--art", str(art)))
    command.extend(("--out", str(output)))
    return command


def render(cli, review, fixture, report, output):
    subprocess.run(report_command(cli, review, report, output, fixture / "art"), check=True)
    return (output / "report.html").as_uri()


def duplicate_first_fact(text):
    facts = re.search(r"(?m)^\s*facts:\s*$", text)
    assert facts is not None, "card fixture has no facts block to mutate"
    fact = re.search(
        r"(?m)^(?P<indent>\s*)-\s*\{\s*label:\s*(?P<label>[^,}]+),"
        r"\s*value:\s*[^}]+\}\s*$",
        text[facts.end() :],
    )
    assert fact is not None, "card fixture has no inline fact to duplicate"
    duplicate = f"{fact['indent']}- {{label: {fact['label']}, value: duplicate}}"
    position = facts.end() + fact.end()
    return text[:position] + "\n" + duplicate + text[position:]


def check_refusal(cli, review, fixture, report, temporary):
    source = report.read_text()
    cases = (
        ("duplicate-fact", duplicate_first_fact(source), "duplicate"),
        (
            "unknown-fact-field",
            replace_once(
                source,
                r"(?m)(^[ \t]*-[ \t]*\{label:[^}\n]*)(})",
                r"\1, unknown-field: true\2",
                "unknown fact field",
            ),
            "unknown-field",
        ),
        (
            "missing-source-line",
            replace_once(
                source,
                r'(?m)(lines:[ \t]*")[^"]+(\")',
                r"\g<1>99999\2",
                "source line",
            ),
            "99999",
        ),
        (
            "missing-png",
            replace_once(
                source,
                r"(?m)^([ \t]*png:)[ \t]*\S+[ \t]*$",
                r"\1 missing-card-fixture.png",
                "PNG path",
            ),
            "missing-card-fixture.png",
        ),
    )
    for name, invalid_text, identifying_error in cases:
        invalid_report = temporary / f"{name}.report.yaml"
        invalid_report.write_text(invalid_text)
        output = temporary / f"{name}-output"
        result = subprocess.run(
            report_command(cli, review, invalid_report, output, fixture / "art"),
            check=False, capture_output=True, text=True
        )
        error = (result.stdout + result.stderr).lower()
        assert result.returncode != 0, f"{name} was accepted"
        assert identifying_error.lower() in error, f"{name} error did not identify the input"
        assert not output.exists() or not any(output.iterdir()), (
            f"{name} wrote report output before it was refused"
        )


def replace_once(text, pattern, replacement, description):
    updated, count = re.subn(pattern, replacement, text, count=1)
    assert count == 1, f"card fixture has no {description} to mutate"
    return updated


def check_text_only(cli, review, temporary):
    report = temporary / "text-only.report.yaml"
    report.write_text("""format: archlens-report/1
revision: directory
title: Text-only fact transition
lead: Facts can appear and disappear between cards.
illustration:
  credit: Local text-only card.
  rows:
    - title: Probe availability
      cards:
        - title: Before
          summary: Only the retired probe was recorded.
          facts:
            - {label: Retired probe, value: skipped}
          anchors: [{file: breaker.js, lines: "4-6"}]
        - title: After
          summary: A new probe appeared.
          facts:
            - {label: New probe, value: observed}
          anchors: [{file: breaker.js, lines: "4-6"}]
""")
    output = temporary / "text-only-output"
    result = subprocess.run(
        report_command(cli, review, report, output), check=False, capture_output=True, text=True
    )
    assert result.returncode == 0, f"text-only card render failed: {result.stderr}"
    text = (output / "report.txt").read_text().lower()
    assert "new · new probe: observed" in text and "missing · retired probe" in text


def source_links(panel):
    headings = panel.locator(":scope > .sn > .sh > .mono").all_inner_texts()
    links = []
    for heading in headings:
        match = re.fullmatch(r"(\S+)\s+@(head|base)(?:\s+.*)?", " ".join(heading.split()))
        assert match is not None, f"unrecognized source heading: {heading!r}"
        links.append((match.group(1), match.group(2)))
    return links


def check_report_text(output):
    report = output / "report.txt"
    assert report.is_file(), "render did not write report.txt"
    text = report.read_text()
    for phrase in (
        "Illustration credit · Original lighthouse study and local circuit breaker run.",
        "Draw the coast",
        "Keep this sharp copy",
        "Cooldown elapsed",
        "t = 31,000 ms · probe sent",
        "~ changed",
        "✕ fault",
        "bloom.js:4-4@head",
        "bloom.js:44-150@head",
        "breaker.js:4-6@head",
        "breaker.js:9-14@head",
        "breaker.js:16-25@head",
    ):
        assert phrase in text, f"report.txt is missing {phrase!r}"


def check_source(page, card_index, expected_headings):
    button = page.locator(".source-link").nth(card_index)
    button.focus()
    page.keyboard.press("Enter")
    panel = page.locator("aside .pn:visible")
    assert panel.count() == 1
    assert panel.get_attribute("id") == "p-" + button.get_attribute("data-open")
    assert source_links(panel) == [(heading, "head") for heading in expected_headings]
    page.keyboard.press("Escape")
    assert not page.locator("aside").is_visible()


def check_marks(page):
    changed = page.locator(".fact.changed:not(.fault)")
    faults = page.locator(".fact.fault")
    combined = page.locator(".fact.changed.fault")
    assert changed.count() == 14, f"expected 14 changed facts, found {changed.count()}"
    assert faults.count() == 2, f"expected 2 fault facts, found {faults.count()}"
    assert combined.count() == 2, f"expected 2 combined facts, found {combined.count()}"
    for fact in changed.all():
        assert fact.locator(".mark").inner_text().strip() == "~"
    for fact in faults.all():
        assert fact.locator(".mark").inner_text().strip() == "✕"


def check_alignment(page):
    columns = page.locator(".card").evaluate_all(
        """cards => cards.map(card => Array.from(card.querySelectorAll('.fact dd'),
            cell => cell.getBoundingClientRect().right))"""
    )
    for values in columns:
        assert values, "card has no fact values"
        assert max(values) - min(values) <= 1, "fact values do not share a right edge"


def check_page(page, url, output, width, theme, filename):
    page.set_viewport_size({"width": width, "height": 820})
    page.emulate_media(color_scheme=theme)
    page.goto(url)
    page.evaluate("Promise.all(Array.from(document.images, image => image.decode()))")
    cards = page.locator(".card")
    assert cards.count() == 8, f"expected eight cards, found {cards.count()}"
    assert page.locator(".card img").count() == 4, "picture cards were lost"
    assert page.locator(".source-link").count() == 8, "cards are missing source links"
    body = page.locator("body").inner_text()
    for text in ("t = 31,000 ms · probe sent", "half-open", "3 / 3"):
        assert text in body, f"card text is missing {text!r}"
    assert "source locations exist" in body.lower(), "source-location footer is missing"
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    check_marks(page)
    check_alignment(page)
    page.screenshot(path=output / filename, full_page=True)
    for card_index, headings in SOURCE_RANGES.items():
        check_source(page, card_index, headings)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    cli, output = args.binary.resolve(), args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="archlens-cards-review-", dir="/tmp") as name:
        temporary = Path(name)
        review = review_tree(cli, EXAMPLE, temporary)
        url = render(cli, review, EXAMPLE, REPORT, output)
        check_report_text(output)
        check_refusal(cli, review, EXAMPLE, REPORT, temporary)
        check_text_only(cli, review, temporary)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            executable_path=shutil.which("google-chrome"),
            args=["--disable-background-networking"],
        )
        page = browser.new_page()
        check_page(page, url, output, 1400, "light", "light.png")
        check_page(page, url, output, 1400, "dark", "dark.png")
        check_page(page, url, output, 390, "light", "phone.png")
        browser.close()


if __name__ == "__main__":
    main()
