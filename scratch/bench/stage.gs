costumes "blank.svg";

# Read by the player page (server/src/player.js injects a small script that polls these two variables and offers a
# "copy results" button). The sprite only ever writes them.
#   bench_status : (0 before the first run, then) "starting" | "running (a) ..." | "done"
#   bench_report : lines separated by "¦" (the stage text, then "DATA ..." and detail lines)
var bench_status = 0;
var bench_report = 0;
