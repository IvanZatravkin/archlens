"""Compatibility entry point: 0.4.1 replaces the single-revision default with paired flow.
The historical 0.4 suite is preserved in decision-browser-v040.py for its original UI.
"""
from pathlib import Path
import runpy
runpy.run_path(str(Path(__file__).with_name('flow-browser-tests.py')), run_name='__main__')
