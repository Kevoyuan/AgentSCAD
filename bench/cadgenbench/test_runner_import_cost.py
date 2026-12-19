"""Preserve isolation between STEP orchestration and drawing projection."""
import os
from pathlib import Path
import subprocess
import sys
import unittest


class RunnerImportCostTests(unittest.TestCase):
    def test_edit_runner_does_not_import_drawing_stack(self):
        # A fresh interpreter is necessary: other tests have loaded the modules.
        worker = """
import sys
import run
for name in ('measure', 'cv2', 'numpy', 'scipy', 'trimesh'):
    assert name not in sys.modules, name
"""
        result = subprocess.run([sys.executable, "-c", worker],
                                cwd=Path(__file__).parent, capture_output=True, text=True,
                                timeout=30, env=dict(os.environ, XDG_CACHE_HOME="/tmp"))
        self.assertEqual(result.returncode, 0, result.stderr)
