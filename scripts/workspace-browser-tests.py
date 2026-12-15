"""Current workspace gate; the old column-layout suite is workspace-browser-v07.py."""
import runpy
from pathlib import Path
runpy.run_path(str(Path(__file__).with_name('cluster-browser-tests.py')), run_name='__main__')
