import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "create-aacr-split.py"


class CreateAacrSplitTest(unittest.TestCase):
    def test_writes_disjoint_pr_scoped_reference_files(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            dataset = root / "dataset"
            dataset.mkdir()
            positive = []
            negative = []
            for index in range(20):
                sample = {
                    "githubPrUrl": f"https://github.com/example/project/pull/{index}",
                    "source_commit": f"source-{index}",
                    "target_commit": f"target-{index}",
                    "project_main_language": "Python",
                }
                positive.append(
                    {
                        **sample,
                        "comments": [
                            {
                                "path": "src/example.py",
                                "note": f"reference-secret-{index}",
                                "category": "Code Defect",
                                "context": "Diff Level",
                                "from_line": 4,
                                "to_line": 4,
                            }
                        ],
                    }
                )
                negative.append({**sample, "comments": []})
            (dataset / "positive_samples.json").write_text(
                json.dumps(positive), encoding="utf-8"
            )
            (dataset / "negative_samples.json").write_text(
                json.dumps(negative), encoding="utf-8"
            )

            output = root / "benchmark-results" / "aacr-pr-split.json"
            subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT),
                    "--dataset",
                    str(dataset),
                    "--output",
                    str(output),
                    "--seed",
                    "17",
                    "--dev",
                    "0.6",
                    "--validation",
                    "0.2",
                    "--test",
                    "0.2",
                ],
                check=True,
                capture_output=True,
                text=True,
            )

            manifest = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(manifest["format"], "aacr-pr-split-v2")
            split_urls = {
                name: {
                    pr["githubPrUrl"] for pr in section["pullRequests"]
                }
                for name, section in manifest["splits"].items()
            }
            self.assertEqual({name: len(urls) for name, urls in split_urls.items()}, {
                "development": 12,
                "validation": 4,
                "test": 4,
            })
            self.assertEqual(
                len(set.union(*split_urls.values())),
                sum(map(len, split_urls.values())),
            )
            self.assertNotIn('"note"', output.read_text(encoding="utf-8"))

            records_root = output.parent / manifest["recordsDirectory"]
            for split_name, section in manifest["splits"].items():
                for pr in section["pullRequests"]:
                    self.assertTrue(pr["referenceFile"].startswith(f"{split_name}/"))
                    record_path = records_root / pr["referenceFile"]
                    record = json.loads(record_path.read_text(encoding="utf-8"))
                    self.assertEqual(record["split"], split_name)
                    self.assertEqual(record["githubPrUrl"], pr["githubPrUrl"])
                    self.assertEqual(len(record["references"]), 1)


if __name__ == "__main__":
    unittest.main()
