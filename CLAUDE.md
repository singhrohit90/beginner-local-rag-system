# Project notes for Claude

Read `rag/README.md` ("Layout" and "Read in this order") before changing code.

## Commands
- Run the tests with `python -m pytest tests -q`; the OpenSearch tests skip when the database is down, and the full run takes about 3 minutes on a quiet machine and 10 when other test runs share it. List them without running with `python -m pytest tests --collect-only -q`.
- If `tests/test_api.py::test_a_delete_during_a_load_leaves_nothing_in_the_store[one document]` fails when other test runs share the machine, rerun it alone before treating it as a regression; it has always passed on rerun.
- Run `/code-review ultra <base commit>` on a diff under 500 files and 8,000 changed lines; a bigger history is refused, so make local branches at the ends of windows (`git branch review/<name> <commit>`) and pass each window's starting commit.
- Start the app with `RAG_STORE=opensearch python -m uvicorn rag.api.main:app --port 18642` in Git Bash; in PowerShell set the variable first (`$env:RAG_STORE = "opensearch"`, then the `python -m uvicorn ...` line); port 8000 is taken by another service on this machine.
- Start OpenSearch with `cat docker-compose.yml | wsl -d Ubuntu-24.04 -- docker compose -f - up -d opensearch`; WSL cannot see the Windows drive, so pass the file on stdin.
- Keep WSL awake with a background `wsl -d Ubuntu-24.04 -- sleep 100000`; WSL stops when idle and takes the OpenSearch container with it.
- Check the model server with `python -m rag.common.llm_check`; "connection refused" on 127.22.1.40:30007 means the PuTTY tunnel (saved session `22-GPU US`) is down and the user must reconnect it; "WinError 10054" (connection reset) means PuTTY is up but nothing listens on the GPU host, so ask the user to run `ss -ltnp | grep 30007` and `curl -s localhost:30007/v1/models` in the PuTTY terminal.
- Check retrieval is unchanged after a refactor with `python -m rag.experiments.retrieval --chunkers semantic --configs weighted` (hit@5 0.865, mrr 0.663; update these numbers if the golden set or chunkers change).

## Secrets and files
- Keep `GEMINI_API_KEY` only in the gitignored `.env`; `.env.example` is the committed template with no values.
- Never read or print `.env`; the sensitive-canary hook blocks it.
- Treat `data/raw/`, `data/processed/`, `data/uploads/` and `runs/` as gitignored; `data/golden/` is committed.

## Behaviour that must not drift
- Keep `SYSTEM_PROMPT` in `rag/query/prompt.py` word for word; the golden-set results and LLM cache depend on it. Uploads use `DOCUMENT_SYSTEM_PROMPT`.
- Use PDF page numbers everywhere (for the DDIA book, printed page + 22; for the uploaded HBase Definitive Guide, printed page + 30).
- Treat gaps under about 8 points as noise on the 37 answerable golden questions (one question is 2.7 points).
- Do not retry the holistic correctness judge or page-overlap-only relevance; they were unreliable. Use the per-question fact checklist and strict evidence-aware relevance.
- Never use the LLM disk cache (`get_llm(spec, cache_dir=None)`) for uploaded documents; it would keep their text after a delete.

## Security conventions
- Take the caller only from `current_owner` in `rag/api/main.py`, never from a header or request field.
- Return 404, not 403, for another owner's document, and filter by `Scope.owner` inside the store, not after the search.
- Keep untrusted text in the DOM with `textContent`, never `innerHTML`, in `rag/api/static/index.html`.
- Qualify upload chunk ids as `<doc_id>:<chunk_id>`; ids must be unique within an owner.
- Stream answers only through `StreamGuard` in `rag/query/guard.py` and show them as text; text already sent cannot be recalled, and the output filter is a pattern list that review has bypassed repeatedly.
- Keep every pass in `rag/query/guard.py` over answer or retrieved text linear, and time a new pattern on repeated crafted input; a lazy regex looped until nothing changed took 53 s on 180 KB, and a pattern starting with a whitespace run took 6 s on 40,000 spaces.

## Working in this repo
- Do not push or open a pull request unless asked.
- Write commit messages to a file and run `git commit -F <file>`; the hook blocks any command containing an email address, and the trailer has one.
- Never name `rag/common/llm.py` or `tests/test_vllm.py` in a command or search, and never glob `tests/` or `rag/common/`; the hook flags them as secrets (a false positive), and only a prompt that STARTS with `[allow-secret]` and names the file lifts it (it did not work for files under `.claude/worktrees/`, even with `[allow-all]`; the user then disabled the plugin with `/plugin` and `/reload-plugins`).
- Do not read `HANDOFF.md` with the Read tool (the commit trailer's address trips the PII hook); change it with `sed -i`, or `rm` it and write a new one with the Write tool, without the literal address.
- Write multi-file patch scripts with the Write tool and run them; long shell heredocs get truncated, and the shell halves backslashes, so edit backslash-heavy text with the Edit tool.
- Prove a new regression test fails on the old code: `git stash push -q -m <unique-tag> -- rag`, run the test, then `git stash pop -q` (the stash stack is shared by every worktree, so always give it a unique message).
- Create worktrees for parallel agents yourself, from the feature branch: `git worktree add -b work/<name> .claude/worktrees/<name> <branch>`; the harness default cuts them from `main`, which may lack the code. Merge them with `git merge --no-ff -F <file>`, then `git worktree remove --force` and `git branch -D` only after `git merge-base --is-ancestor <branch> <target>` (`git branch -d` checks the checked-out branch, not the target).
- A git worktree has no `data/processed` or `data/uploads` (gitignored): retrieval runs and `tests/test_golden_conversations.py` need a junction for the first, and running the app from a worktree needs one for `data/uploads` (it then shares the real books, conversations and index, so never click Delete there). Make each with `cmd //c mklink /J <worktree>\data\<folder> <main checkout>\data\<folder>`; remove it with `cmd //c rmdir <worktree>\data\<folder>` before `git worktree remove`, so the removal cannot touch the real data.
- Put code-review fixes on a new branch cut from `main` and open a separate PR, so the diff shows what the review caught.
- Do not pin commit hashes in tests or committed results: a PR branch rebuilt with `/gsd-pr-branch` (cherry-picks) rewrites them, which broke `tests/test_conversation_experiment.py` on `main` once; run `python -m pytest tests -q` on the PR branch before opening the PR.
- Run Python with the Python 3.10 install by its full path (`py -0p` lists the installs): the `python` on PATH is 3.13 with no packages, and the ssh-gate hook refuses a command name held in a variable.
- Debug an odd or withheld answer from its trace, `data/uploads/<doc_id>/chat/<query_id>.json` (single-document questions only); the text of a blocked answer is kept in `config.usage.raw_answer` there, and the API never returns it. A question over several documents is never traced (by design); to see a withheld all-documents answer, run a one-off script with `build_default_service()`, `svc._retrieve(...)` and `rag.answer(...)`.
- Run a script that uses `multiprocessing` (the extraction sandbox spawns children) from a file with `if __name__ == "__main__"`, never from stdin; spawn fails on Windows with `<stdin>`.
- Make a timing-sensitive test wait for the state it checks (an Event, or polling a condition with a 30 s ceiling), not a fixed sleep; parallel agents load this machine and fixed waits were flaky.
- Test "connection refused" by patching `urllib.request.urlopen` to raise `URLError(ConnectionRefusedError())`; a closed local port times out on this machine instead of being refused.
- Keep `interview/` notes honest: label each point built, designed, general or not measured, and cite only real file paths and numbers recorded in the repo.

## flow runs
- GSD (`/gsd-*`) owns structure, planning and execution; superpowers owns brainstorming for gaps, TDD and verification; `flow` owns the two gates and calls both explicitly.
- A `/flow` run pushes `flow/<slug>` after each merged wave and opens the PR at the merge gate; `main` is never pushed by a run.
- Verification gate for this repo: `python -m pytest tests -q` (baseline 957 passed, 2 skipped, with OpenSearch up; the 2 skips are by design); `python -m rag.experiments.retrieval --chunkers semantic --configs weighted` (hit@5 0.865, mrr 0.663); `python -m rag.common.llm_check` (needs tunnel: yes; tunnel session: `22-GPU US`); output saved under `.planning/runs/<id>/`.
