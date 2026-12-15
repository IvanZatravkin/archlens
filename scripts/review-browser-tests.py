"""Current three-view browser regression suite (navigation and evidence)."""
from pathlib import Path
import runpy
runpy.run_path(str(Path(__file__).with_name('navigation-browser-tests.py')),run_name='__main__')
