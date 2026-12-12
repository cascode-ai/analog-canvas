"""Pressure at the regional maintenance command boundary."""
import importlib.util
import io
import pathlib
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('timer', pathlib.Path(__file__).with_name('scheduled-tick.py'))
timer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(timer)


class TimerTest(unittest.TestCase):
    def test_foreground_load_pauses_optional_work_and_reports_disk_separately(self):
        class Entrance:
            def open(self, url, timeout):
                response = io.BytesIO(b'{"ready":true}')
                response.headers = {'x-canvas-foreground-wait-ms': '350'}
                return response

        self.assertGreaterEqual(timer.foreground_wait(Entrance()), 350)
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            self.assertIsNone(timer.pressure(root, 'io'))
            (root/'io.pressure').write_text('full avg10=1.5 avg60=2.5 avg300=0.32 total=170')
            (root/'memory.pressure').write_text('full avg10=0.1 avg60=15.0 avg300=4 total=30')
            self.assertEqual(timer.pressure(root, 'io'), 2.5)
            self.assertEqual(timer.pressure(root, 'memory'), 15)


if __name__ == '__main__':
    unittest.main()
