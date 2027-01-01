"""Run the shared geometry probe in a real browser on synthetic pictures and check which violations it classifies as blocking."""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from browser_probes import OVERFLOW_JS, blocking  # noqa: E402

from playwright.sync_api import sync_playwright

LABEL = '<g class="wire"><rect class="pill-r" x="100" y="100" width="60" height="16"/><text x="104" y="112" font-size="10">label</text><path class="w" d="M 20 90 H 100"/></g>'


def picture(wires, lanes='', width=900, height=600):
    return (
        f'<svg class="pic" viewBox="0 0 {width} {height}" width="{width}" height="{height}">'
        f'{lanes}{LABEL}{wires}</svg>'
    )


def wire_at(y, stroke, cls='w'):
    return f'<g class="wire"><path class="{cls}" stroke-width="{stroke}" d="M 20 {y} H 300"/></g>'


def codes(page, svg):
    page.set_content(f'<body style="margin:0">{svg}</body>')
    return page.evaluate(OVERFLOW_JS)


def near_label(found):
    return [v for v in found if v['code'] in ('wire-near-label', 'bundle-wire-near-label')]


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get('CHROMIUM') or None)
        page = browser.new_page(viewport={'width': 1440, 'height': 1000})

        # Label block spans y 100..116. A wire is measured by its centreline; only the painted edge counts as visible gap.
        suggested = near_label(codes(page, picture(wire_at(97, 1.2))))
        assert [v.get('severity') for v in suggested] == ['suggestion'], suggested

        for y, stroke, why in [
            (100, 1.2, 'wire exactly on the label edge'),
            (99.4, 1.2, 'stroke paint reaches the label'),
            (108, 1.2, 'wire through the label'),
        ]:
            found = near_label(codes(page, picture(wire_at(y, stroke))))
            assert found and blocking(found) == found, (why, found)

        bundle_suggested = near_label(codes(page, picture(wire_at(96.5, 3.5, 'bundle-wire'))))
        assert [v.get('severity') for v in bundle_suggested] == ['suggestion'], bundle_suggested
        bundle_overlap = near_label(codes(page, picture(wire_at(98.8, 3.5, 'bundle-wire'))))
        assert bundle_overlap and blocking(bundle_overlap) == bundle_overlap, bundle_overlap

        # A thick wire whose centreline clears the 4.5 px rule still paints over the label edge.
        thick_over = near_label(codes(page, picture(wire_at(95.4, 10))))
        assert thick_over and blocking(thick_over) == thick_over, thick_over

        # Ink is covered by the painted stroke, not the centreline: a thick wire beside a text overwrites it.
        text = '<g class="bx"><rect class="frame" x="400" y="300" width="100" height="80"/><text x="410" y="340" font-size="10">node</text></g>'
        beside_text = codes(page, picture('<g class="wire"><path class="w" stroke-width="8" d="M 380 328 H 520"/></g>', text))
        assert 'wire-crosses-text' in [v['code'] for v in blocking(beside_text)], beside_text

        # Each wire is judged by its own stroke: a thick wire elsewhere cannot turn a clear thin wire into a blocker.
        thin_near = near_label(codes(page, picture(wire_at(97, 1.2) + wire_at(400, 8))))
        assert [v.get('severity') for v in thin_near] == ['suggestion'], thin_near

        # Crossing a block that holds no text or port is a routing suggestion; drawing over a port that is not the wire's own fails.
        frame = '<g class="bx"><rect class="frame" x="150" y="300" width="100" height="80"/></g>'
        crossing = codes(page, picture(wire_at(340, 1.2), frame))
        assert [(v['code'], v.get('severity')) for v in crossing] == [('wire-crosses-box', 'suggestion')], crossing

        crossing_wires = codes(page, picture(wire_at(340, 1.2) + '<g class="wire"><path class="w" d="M 100 250 V 450"/></g>'))
        assert [(v['code'], v.get('severity')) for v in crossing_wires] == [('wires-cross', 'suggestion')], crossing_wires

        # Two wires drawn along one line cannot be told apart, even across a block that alone would only be a suggestion.
        twin = '<g class="wire"><path class="w" d="M 120 340 H 280"/></g>'
        coincident = codes(page, picture(wire_at(340, 1.2) + twin, frame))
        assert ('wires-coincide', None) in [(v['code'], v.get('severity')) for v in coincident], coincident

        # Wires that leave one port share its stem by design.
        fan_out = '<g class="wire"><path class="w" d="M 20 340 H 200 V 420"/></g><g class="wire"><path class="w" d="M 20 340 H 200 V 260"/></g>'
        assert not [v for v in codes(page, picture(fan_out)) if v['code'] == 'wires-coincide']

        # After a shared stem the wires must part: one that stops inside the other, or rejoins its line later, is hidden.
        stem_hidden = '<g class="wire"><path class="w" d="M 20 340 H 400"/></g><g class="wire"><path class="w" d="M 20 340 H 250"/></g>'
        stem_rejoin = '<g class="wire"><path class="w" d="M 20 340 H 200 V 420 H 300"/></g><g class="wire"><path class="w" d="M 20 340 H 200 V 260 V 420 H 350"/></g>'
        stem_parted = '<g class="wire"><path class="w" d="M 20 340 H 400"/></g><g class="wire"><path class="w" d="M 20 340 H 250 V 420"/></g>'
        for svg in (stem_hidden, stem_rejoin):
            assert ('wires-coincide', None) in [(v['code'], v.get('severity')) for v in codes(page, picture(svg))], svg
        assert not [v for v in codes(page, picture(stem_parted)) if v['code'] == 'wires-coincide']
        # Two wires between the same two ports show both ends, so drawing them on one line hides nothing.
        twin_calls = '<g class="wire"><path class="w" d="M 20 340 H 400"/></g><g class="wire"><path class="w" d="M 20 340 H 400"/></g>'
        assert not [v for v in codes(page, picture(twin_calls)) if v['code'] == 'wires-coincide']

        pin = '<circle class="port-pin output" cx="200" cy="300" r="3.5"/>'
        covered = codes(page, picture(wire_at(300, 1.2), pin))
        assert [v['code'] for v in blocking(covered)] == ['wire-covers-port'], covered
        # Centreline 1 px outside the pin's box, but the 3 px stroke is painted over it.
        grazing = codes(page, picture(wire_at(304.5, 3), pin))
        assert [v['code'] for v in blocking(grazing)] == ['wire-covers-port'], grazing
        clear = codes(page, picture(wire_at(312, 3), pin))
        assert not [v for v in clear if v['code'] == 'wire-covers-port'], clear
        own_end = '<g class="wire"><path class="w" d="M 20 300 H 200"/></g>'
        assert not [v for v in codes(page, picture(own_end, pin)) if v['code'] == 'wire-covers-port']

        # Lane layout in a 400 px tall viewport. The box sits at y 500..560 in a lane 0..1400 with a header to y 30, so both voids exceed 220 px.
        page.set_viewport_size({'width': 1440, 'height': 400})
        def lane_picture(extra_wire, with_box=True, height=1400):
            lane = f'<rect class="lane" x="0" y="0" width="300" height="{height}"/><g class="lh"><rect class="hd" x="0" y="0" width="300" height="30"/></g>'
            box = '<g class="bx"><rect class="frame" x="20" y="500" width="260" height="60"/></g>' if with_box else ''
            return picture(extra_wire, lane + box, height=height)

        def lane_findings(svg):
            return sorted(((v['code'], v.get('severity')) for v in codes(page, svg) if v['code'].startswith('lane-')), key=str)

        both_voids = sorted([('lane-empty-void', 'suggestion'), ('lane-empty-void', 'suggestion'), ('lane-top-gap', 'suggestion')], key=str)
        assert lane_findings(lane_picture('')) == both_voids

        # A route taller than the viewport through the top void makes that void (and the gap above the box) blocking; the bottom void stays harmless.
        tall_top = '<g class="wire"><path class="w" d="M 40 40 V 480"/></g>'
        assert lane_findings(lane_picture(tall_top)) == sorted(
            [('lane-empty-void', None), ('lane-empty-void', 'suggestion'), ('lane-top-gap', None)], key=str
        )

        # A tall route outside the lane's columns leaves its voids harmless.
        tall_elsewhere = '<g class="wire"><path class="w" d="M 600 40 V 480"/></g>'
        assert lane_findings(lane_picture(tall_elsewhere)) == both_voids

        tall_bottom = '<g class="wire"><path class="w" d="M 40 560 V 1000"/></g>'
        assert lane_findings(lane_picture(tall_bottom)) == sorted(
            [('lane-empty-void', 'suggestion'), ('lane-empty-void', None), ('lane-top-gap', 'suggestion')], key=str
        )

        # A detour whose ends are close but whose route is taller than the viewport cannot be seen whole.
        detour = '<g class="wire"><path class="w" d="M 40 40 V 1300 H 80 V 70"/></g>'
        assert ('lane-empty-void', None) in lane_findings(lane_picture(detour))

        assert lane_findings(lane_picture('', with_box=False)) == [('lane-empty-void', None)]

        browser.close()
    print('browser probe classification ok')


if __name__ == '__main__':
    main()
