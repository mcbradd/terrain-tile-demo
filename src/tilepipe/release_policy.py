"""Required evidence roles are verifier policy, never supplied by the draft archive."""
from tilepipe.release_unity import AOIS

PROFILES = ("workstation", "mobile_ar", "integrated_laptop")
MEASURED = {f"w04-{aoi}-{profile}-{case}" for aoi in AOIS for profile in PROFILES
            for case in ("b0", "b1", "b2", "b3", "b4", "sustained")}
MEASURED |= {"w04-switching-streaming", "w04-cold-warm", "w06-reference-web", *(f"w10-startup-{aoi}" for aoi in AOIS)}
DETERMINISTIC = {"w07-lifecycle", "w08-p4", "w10-candidate-tasks"}
VISUAL = {"w05-blender", "w11-media", "w12-privacy"}
REQUIRED_ROLES = {**dict.fromkeys(MEASURED, "measured"), **dict.fromkeys(DETERMINISTIC, "deterministic_check"),
                  **dict.fromkeys(VISUAL, "agent_visual_review")}
