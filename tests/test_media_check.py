from copy import deepcopy

import pytest

from tilepipe.media_check import captions, validate_probe, check_chapters
from tilepipe.release_archive import ReleaseError

ID = "a" * 64
PROBE = {"streams": [{"codec_type": "video", "codec_name": "h264", "width": 1920,
                       "height": 1080, "pix_fmt": "yuv420p"}],
         "format": {"duration": "2", "tags": {"comment": "content_id=" + ID}}}
VTT = f"WEBVTT\n\nNOTE content_id={ID}\n\n00:00:00.000 --> 00:00:01.000\nSynthetic test clip.\n"


def test_valid_encoded_contract_and_captions():
    assert validate_probe(PROBE, size=100, content_id=ID) == 2
    assert len(captions(VTT, 2, ID)) == 1


@pytest.mark.parametrize("field,value", [("width", 1280), ("codec_name", "vp9"), ("pix_fmt", "yuv444p")])
def test_wrong_video_properties_rejected(field, value):
    probe = deepcopy(PROBE)
    probe["streams"][0][field] = value
    with pytest.raises(ReleaseError):
        validate_probe(probe, size=100, content_id=ID)


@pytest.mark.parametrize("duration,size", [("181", 100), ("nan", 100), ("2", 60 * 1024 * 1024 + 1)])
def test_duration_and_actual_bytes_limits(duration, size):
    probe = deepcopy(PROBE)
    probe["format"]["duration"] = duration
    with pytest.raises(ReleaseError):
        validate_probe(probe, size=size, content_id=ID)


@pytest.mark.parametrize("text", [VTT.replace(ID, "b" * 64), VTT.replace("00:00:01.000", "00:00:03.000"),
    VTT.replace("00:00:00.000", "00:60:00.000"), VTT + "\n00:00:00.500 --> 00:00:01.500\nOverlap\n"])
def test_stale_or_malformed_captions_rejected(text):
    with pytest.raises(ReleaseError):
        captions(text, 2, ID)


def test_chapters_match_complete_timeline_and_transcript():
    doc = {"schema": 1, "content_id": ID, "chapters": [{"id": "intro", "title": "Introduction", "start": 0, "end": 2}]}
    transcript = f'<section id="intro">A readable caption</section><footer>{ID}</footer>'
    cues = [{"text": "A readable caption"}]
    assert len(check_chapters(doc, transcript, cues, duration=2, content_id=ID)) == 1
    with pytest.raises(ReleaseError):
        check_chapters(doc, transcript.replace('id="intro"', 'id="wrong"'), cues, duration=2, content_id=ID)
    with pytest.raises(ReleaseError):
        check_chapters(doc, transcript, [{"text": "Missing caption"}], duration=2, content_id=ID)
    with pytest.raises(ReleaseError):
        check_chapters(doc, transcript, cues, duration=3, content_id=ID)
