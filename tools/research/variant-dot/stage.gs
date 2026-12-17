costumes "blank.svg";

# Cloud variables, see docs/protocol.md. All four must be READ somewhere or goboscript deletes them.
#   f0, seq, st : server -> project
#   ev          : project -> server (named `ev` because `in` is a goboscript keyword)
cloud f0;
cloud seq;
cloud ev;
cloud st;

# "when stage clicked" is event driven, so very short clicks are never missed (polling mouse_down() can miss them).
# The main sprite does the work (stage cannot use the pen or costumes).
onclick {
    broadcast "click";
}
