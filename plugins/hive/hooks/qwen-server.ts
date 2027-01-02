// Runs the local model's server and ends it when nobody needs it. Detached from Claude Code, so a closed
// or crashed session never leaves 13 GB in use. Args: state folder, serve script, idle seconds.
export const QWEN_SERVER_SH = String.raw`
d=$1; idle=$3
mkdir -p "$d" && cd "$d" || exit 1
old=$(cat pid 2>/dev/null)
[ -n "$old" ] && ps -p "$old" -o command= | grep -q hive-qwen-server && exit 0
echo $$ > pid; rm -f stop; touch use
"$2" > log 2>&1 &
s=$!
while kill -0 $s 2>/dev/null; do
  sleep 3
  # a running job, or the user's own session on the local model
  if pgrep -f '^[^ ]*claude [-]-bare' >/dev/null; then touch use; continue; fi
  used=$(stat -f %m use 2>/dev/null || stat -c %Y use)
  if [ -e stop ] || pgrep -ix blender >/dev/null || [ $(($(date +%s) - used)) -gt "$idle" ]; then
    kill $s; for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 $s 2>/dev/null || break; sleep 1; done
    kill -9 $s 2>/dev/null
  fi
done
rm -f pid stop
`
