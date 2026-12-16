costumes "blank.svg";

# Downstream (server -> project): f0 holds the payload, seq is written LAST and acts as "frame ready".
# Upstream (project -> server): rep carries "hello" at start, then "<seq>,<milliseconds>" after each frame.
cloud f0;
cloud seq;
cloud rep;
