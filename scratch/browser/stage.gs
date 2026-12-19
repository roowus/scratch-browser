costumes "blank.svg";

# Cloud variables, see docs/protocol.md. All of them must be READ somewhere or goboscript deletes them.
#   f0, f1, f2, seq, st : server -> project. f0..f2 are the RING_K = 3 frame slots (frame n lives in f<n mod 3>)
#   ev                  : project -> server (named `ev` because `in` is a goboscript keyword)
#   evk                 : project -> server, ONLY the key down / up events (kd / ku) in their own rolling list,
#                         so a burst of other events can never evict a `ku` and leave a key stuck down
#   link                : server -> project, the personal /play/<token> URL minted by the `c` claim event
#                         or the auto-claim (docs/claiming.md "The two links"). The project copies it into
#                         `my_link` and shows it on the fallback screen; cloud values survive reconnects
#                         and green flags, so the link keeps showing until a fresh claim replaces it.
#   l2                  : server -> project, the SECOND link of the same minted claim: the TurboWarp
#                         share link with the token in the hostname (cloud_host + the /ext extension
#                         parameters). The monitor lists it BEFORE the mirror link. Not sent without a
#                         configured WILDCARD_BASE, and never on scratch.mit.edu (there the bridge owns
#                         the links via cq/cr) -- so on Scratch this variable just sits empty; see the
#                         cloud budget note below and docs/scratch-bridge.md.
#   cq, cr              : the Scratch-cloud claim bridge (docs/scratch-bridge.md), used ONLY on
#                         scratch.mit.edu: cq carries the visitor's encoded claim request to the bridge,
#                         cr carries the bridge's encoded answer (the two links) back. Encoded digit
#                         pairs only -- Scratch's cloud strips letters, and every cloud message here is
#                         digits by construction (server/src/scratch-bridge-codec.js is the contract).
# Scratch allows 10 cloud variables per project; the TURBOWARP pipeline is 9 (f0 f1 f2 seq ev evk st
# link l2) and cq/cr are the Scratch bridge's two: 11 declared in total. TurboWarp (where l2 is the
# one that matters) has no such cap, but the plain-Scratch DELIVERABLE needs l2 demoted to a normal
# variable before it can be uploaded (Scratch refuses an 11th cloud variable) -- a one-line change in
# the deliverable bake, next to the extension stripping (docs/scratch-bridge.md "cloud-variable budget").
# The ring CANNOT grow beyond 3 slots.
cloud f0;
cloud f1;
cloud f2;
cloud seq;
cloud ev;
cloud evk;
cloud st;
cloud link;
cloud l2;
cloud cq;
cloud cr;

# "when stage clicked" is event driven, so very short clicks are never missed (polling mouse_down() can miss them). It handles the
# chrome bar buttons and is the fallback for page clicks the render loop's mouse poll missed; drags are polled (docs/project-ui.md).
# The main sprite does the work (stage cannot use the pen or costumes).
onclick {
    broadcast "click";
}
