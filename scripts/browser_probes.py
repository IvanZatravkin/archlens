"""Browser probes shared by the staging report test and the pre-owner page audit.

`OVERFLOW_JS` and `FRAME_OVERFLOW_JS` return typed violations, `{code, detail}`, where `code` is a stable
identifier that the audit maps to an issue class. Consumers never classify by the detail text.
`SMALLEST_TEXT_JS` returns the smallest on-screen font size of the matched pictures.
"""

from probe_wires import OVERFLOW_JS
from probe_frames import FRAME_OVERFLOW_JS
from probe_geometry import SMALLEST_TEXT_JS


def blocking(violations):
    """Violations that fail a page; a `suggestion` severity marks layout that stays readable but could be routed better."""
    return [v for v in violations if v.get('severity') != 'suggestion']
