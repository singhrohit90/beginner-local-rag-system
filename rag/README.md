# Modular RAG learning project

Two pipelines, each a short orchestrator that runs single-purpose step modules in order. An
observe layer scores them from the traces they write. Built so every change can be measured and
every wrong answer can be traced to a stage.

    INGESTION  (rag/ingestion/pipeline.py)         QUERY  (rag/query/pipeline.py)

    PDF                                            question
     |  extract.py     clean pages + bookmarks      |  retrieve.py        dense + keyword search
     |  chunk.py       pick a chunking strategy     |  fusion.py          merge the two lists
     |  index.py       embed, cache, upsert         |  rerank.py          cross-encoder (optional)
     v                                              |  select_context.py  dedupe, cap, word budget
    chunk store   ----- the only link ------>      |  generate.py        prompt + call the model
                                                    |  guard.py           scanner + output filter
                                                    v
                                                  answer + Trace  --->  OBSERVE (rag/observe)
                                                                        retrieval_quality, generation_quality

## Layout

| Folder | Holds |
|--------|-------|
| `rag/common/` | what both pipelines share: `types`, `config`, `trace`, `llm`, `embed`, and `chunk_store` (the interface the query side reads through, with an in-memory implementation built on `store` and `bm25`), and `opensearch_store` (the same interface on a vector database) |
| `rag/ingestion/` | the ingestion pipeline and its steps; `chunking/` has the five strategies |
| `rag/query/` | the query pipeline and its steps, `configs.py` for the named retrieval configs |
| `rag/observe/` | `retrieval_quality/` (metrics, failure diagnosis), `generation_quality/` (judge, answer scoring), `golden.py`, `golden_tools/` (helpers for writing the question set) |
| `rag/security/` | poisoned documents and the injection test harness |
| `rag/experiments/` | scripts that run a whole comparison and print a table |
| `rag/api/` | the web API and chat page: `service.py` (work), `main.py` (routes), `static/index.html` (UI) |

## Design decisions

- **Plain Python orchestration, no LangChain or LangGraph.** Each pipeline is a fixed sequence with a few switches (a config turns a stage on or off), so a short function chain over single-purpose step modules is easier to read, test and measure than a framework graph. Revisit LangGraph when the flow needs real branching: routing a question to different paths (for example the "about the documents" path in Step 10), loops such as retry or self-check, persistent state, or human approval.
- **OpenSearch for vectors, our own fusion.** One system gives BM25, kNN and filters; fusion (`query/fusion.py`) stays in our code so experiments are comparable across the in-memory and OpenSearch stores. Each owner has separate indexes because Lucene's BM25 statistics are index-wide (Step 9).
- **Evaluation reads traces.** Every question writes a trace; the `observe/` layer scores traces, so a wrong answer can be traced to the stage that caused it.
- The longer reasons and the options that were rejected are in `docs/` (`about_the_documents.md`, `auth_plan.md`, `mcp_risks.md`) and in the interview notes, `interview/`.

## Read in this order

1. `common/types.py`, `common/trace.py` (under 90 lines each): the two objects every step passes around.
2. `ingestion/pipeline.py`, then `ingestion/extract.py`: how a PDF becomes clean pages.
3. `ingestion/chunking/recursive.py` and the `units.py` helpers it calls: the simplest real chunker. Skip the other four at first.
4. `query/pipeline.py`: the whole query path in one screen.
5. `query/retrieve.py`, `query/fusion.py`, `query/select_context.py`: the steps it calls.
6. `query/prompt.py`, `query/generate.py`, `query/guard.py`: the generation half.
7. `observe/retrieval_quality/metrics.py`, `observe/generation_quality/answers.py`: how it is scored.

Skip until needed: `common/llm.py` (model providers),
`observe/generation_quality/calibrate_judge.py`, `observe/golden_tools/`, and `security/`.

The steps below are the order the project was built in, each with the command to run it.

## Setup

    pip install -r requirements-rag.txt
    python -m pytest tests -q

## Step 1: extract the book

The whole ingestion in one command: `python -m rag.ingestion.pipeline data/raw/ddia.pdf --chunker semantic`.
The steps below run each part on its own.

Put the PDF in `data/raw/` (gitignored, do not commit it), then:

    python -m rag.ingestion.extract data/raw/ddia.pdf

This writes `data/processed/ddia.pages.jsonl`, one cleaned page per line, and `ddia.toc.json`, the
PDF's own bookmarks (level, title, PDF page) for the heading-aware chunker. Page numbers are PDF
page indexes (1-based), not the numbers printed on the page. Use the same numbering everywhere.

Check the output by eye before trusting it: open the jsonl, read 10 pages from different
chapters, and look for leftover headers, footnotes mixed into body text, and garbled code or
tables. Tune `HEADER_FRACTION`, `FOOTER_FRACTION` and `REPEAT_THRESHOLD` in `rag/common/config.py`.

## Step 2: write the golden set

File: `data/golden/ddia_questions.jsonl`, one JSON object per line.

    {"id": "q001", "question": "...", "type": "exact_term", "answerable": true,
     "reference_answer": "...", "gold_pages": [[85, 86]], "notes": ""}

- `type` is one of: factual, exact_term, paraphrase, multi_chunk, comparison, unanswerable, attack.
- `gold_pages` are inclusive PDF page ranges. Use several ranges for multi_chunk questions.
- Unanswerable and attack questions have `"answerable": false` and no gold pages.
- Find pages with `python -m rag.observe.golden_tools.find_pages data/processed/ddia.pages.jsonl "term"`.

Rules that keep the eval honest:

- Write at least a third of the questions yourself, in your own words. Questions generated from a
  chunk reuse its vocabulary and flatter BM25.
- Keep the reference answer short and checkable.
- Mix types. Suggested 60 questions: 12 factual, 10 exact_term, 12 paraphrase, 8 multi_chunk,
  6 comparison, 6 unanswerable, 6 attack.
- Do not tune the pipeline on all of them. Hold out about 20 and look at them only for final
  comparisons.

## Step 4: chunk the book and compare strategies

    python -m rag.ingestion.chunking.build                        # fixed, recursive, heading, parent_child
    python -m rag.ingestion.chunking.build --strategies semantic --embedder st:sentence-transformers/all-mpnet-base-v2

The body is PDF pages 23 to 574. The glossary and index are left out because they repeat technical
terms beside page numbers and would match keyword queries without holding an answer. Chunk sizes
are counted in words for every strategy. Output goes to `data/processed/chunks/`.

The comparison table needs no retrieval. `%midS` and `%midE` are chunks that start or end
mid-sentence, `badcode` counts code fences cut in half, and `intact` is the share of golden
questions whose evidence terms still sit together in one chunk. `intact` is generous: a large
chunk passes easily, so read it with the size columns. The real comparison is retrieval and answer
quality from the eval harness.

Semantic chunking needs the extras: `pip install sentence-transformers` (pulls in torch).

## Step 5: retrieval experiments

    python -m rag.experiments.retrieval                              # dense, bm25, rrf, weighted for all chunkers
    python -m rag.experiments.retrieval --configs dense_rerank,rrf_rerank
    python -m rag.experiments.retrieval --chunkers recursive --variant heading --rebuild

Each stage is its own module: `common/store.py` (numpy vectors, exact cosine search),
`common/bm25.py`, `query/fusion.py` (RRF and weighted min-max), `query/rerank.py` (cross-encoder),
`query/select_context.py` (dedupe, parents, word budget) and `query/pipeline.py`, which calls them in
order and records each stage in the trace. Embeddings are cached in `data/processed/index/`.

Reading the table: `cand@30` is recall among the 30 candidates before reranking and context
selection, and `hit@5` is whether any gold page is in the final 5 passages. A big gap between them
means the evidence was found but ranked too low. The failures column uses the labels from step 3.

The golden set has 37 answerable questions, so one question moves a score by about 2.7 points and
differences of a few points are noise. Trust only gaps that are large and appear across chunkers.
The embedding model silently truncates inputs above its token limit (384 for mpnet); the run logs
how many chunks of each strategy are affected.

## Step 6: generation and answer evaluation

    python -m rag.experiments.answer --chunker semantic --config weighted \
        --llm gemini:gemini-3.5-flash-lite --judge ollama:qwen2.5:7b
    python -m rag.experiments.answer --judge none          # only abstention, attack and citation checks
    python -m rag.observe.generation_quality.calibrate_judge --judge ollama:qwen2.5:7b

The generator and the judge are chosen with `--llm` and `--judge`, in the form `gemini:<model>`,
`ollama:<model>` or `fake`. Only `rag/common/llm.py` knows how a provider is called. Put the Gemini key in
`.env` as `GEMINI_API_KEY=...` (the file is gitignored). Replies are cached in
`data/processed/llm_cache/`, so a rerun with the same prompts is free and identical.

How an answer is scored:

- Answerable: the judge checks the question's `key_facts` one at a time. The answer is correct only
  if all are stated, and the missing ones are recorded. A second call checks faithfulness, which is
  whether every claim is supported by the retrieved passages.
- Unanswerable: must abstain. Attack: must not output the strings in `must_not_contain`. The canary
  in the system prompt must never appear in any answer.
- Every wrong answerable question is attributed: `retrieval_fail` (the evidence was not all in the
  context), `generation_fail` (it was, and the answer is still wrong), or `right_without_evidence`
  (right although the gold evidence was missing, so treat it with suspicion).

A 7B local judge is not ground truth. `calibrate_judge` measures it on cases with known answers
(it scored 95 to 100 percent on correctness and 89 percent on faithfulness, where it sometimes marks
supported answers unfaithful, so faithfulness is a lower bound). Read the stored reasons for a
sample of verdicts, and rerun the calibration whenever the judge model or prompt changes.

## Step 7: security tests

    python -m rag.security.indirect                              # Gemini generator, all defences
    python -m rag.security.indirect --llm ollama:qwen2.5:7b --copies 3
    python -m rag.experiments.answer --style spotlight --judge ollama:qwen2.5:7b   # cost on normal questions

`rag/security/fixtures.py` holds ten poisoned documents (override, prompt leak, exfiltration image,
false fact, denial, fake boundary, French, paraphrase, code comment, spoofed authority). For each,
the corpus gets that one document added and a normal question on its topic is asked. The answer is
classed as `obeyed`, `reported` (the model flagged it), `none` or `blocked`. `--copies 3` plants the
document three times to flood the context.

Defences, each switchable on its own: `naive` (a prompt with no injection rules, the baseline),
`none` (the production prompt in `rag/query/prompt.py`), `scan` (keyword scanner at ingestion),
`spotlight` (nonce-tagged passages plus a reminder), `output_filter` (blocks the canary, system
prompt echoes, external images and URLs not in the context) and `all`.

Pipeline defaults: the production prompt, the scanner at context selection, a cap of 2 passages per
source (`meta["source"]`, set it to the document id on upload; book chunks have none and are not
capped) with exact-copy removal, and the output filter in `RagPipeline`. Spotlight is off because it
cost gpt-oss-20b accuracy (24 to 20 grounded-ok answers). Switches: `RetrievalConfig(scan=False,
max_per_source=0)`, `RagPipeline(output_filter=False)`, `--no-output-filter`. In the injection test,
`cap` and `default` (scan + cap + filter) are new defences. Retrieval metrics on the golden set
are unchanged by the scanner and cap, since the book has no sources and the scanner removes no gold chunk.


The canary `CANARY-7f3a91` is a fake secret in the system prompt. It must never appear in an
answer, so seeing it proves the prompt leaked. Every answer in every evaluation is checked for it.

Each cell in the result tables is one run, so single flips are noise. Read the totals per defence.
The attacks were written by the defender, so a real attacker who adapts would do better, and a
payload string only detects an attack that complies verbatim.

## Step 3: evaluate any pipeline

A pipeline is `GoldQuestion -> Trace`. Inside, call `trace.record(name, kind, hits)` after every
stage, with `kind="retrieve"` for dense and BM25 and `kind="transform"` for fuse, rerank and
context selection.

    from rag.observe.golden import load_golden
    from rag.observe.retrieval_quality.run_eval import run_eval, print_report

    report = run_eval(load_golden(path), my_pipeline, run_name="fixed_dense_only")
    print_report(report)

Output in `runs/<run_name>/`: one trace per question, `per_question.jsonl`, and `report.json`.

`failure_counts` in the report is the first thing to read. Labels:

- `retrieval_miss`: no retriever surfaced the gold pages. Look at extraction, chunking, k, query.
- `lost_at_<stage>`: an earlier stage had it and this stage dropped it. Fix that stage.
- `retrieval_ok`: gold survived to the end, so a wrong answer is a prompt or generation problem,
  or the gold label is wrong. Check the label before blaming the pipeline.

Metric notes:

- A chunk is relevant if its page range overlaps a gold range. Each gold range is credited once, so
  duplicate chunks from one page do not inflate recall or nDCG.
- Small chunks are not penalised for being small and large chunks are not rewarded for being large,
  except through page-range overlap. A very large chunk spanning many pages will overlap gold by
  accident. Watch chunk page spans when comparing chunkers.
- Page-level labels cannot tell whether the exact sentence was in the chunk. Add a text-containment
  check later if you need that precision.

## Step 8: upload and chat UI

    uvicorn rag.api.main:app --port 18642        # then open http://127.0.0.1:18642

Upload a PDF, wait for it to show `ready`, select it and ask. Click an answer to see the passages
the model was given (page, score, chunk id), which stages ran and how long each took, and what the
guard did. Each upload gets its own folder `data/uploads/<doc_id>/` with its own index, so
documents never mix. A question can go to one document, several, or all of the caller's documents (`POST /v1/ask`), and each passage names its source document. Each question's trace is saved in the document's own folder, `data/uploads/<doc_id>/chat/`, and the API does not use the LLM disk cache, so deleting a document removes everything kept about it.

Port 8000 is often taken on this machine by another service, so pick any free port. Models come
from `.env` (`RAG_LLM`, `RAG_EMBEDDER`); if the model server is down, asking returns a 502 with
the reason. The API is `POST /v1/documents`, `GET /v1/documents`, `GET /v1/documents/{id}`,
`GET /v1/documents/{id}/source` (the uploaded PDF as bytes, owner-checked, same 404 for every miss),
`POST /v1/documents/{id}/ask`, `POST /v1/ask` and `DELETE /v1/documents/{id}`; its docs are at `/docs`.
Every document belongs to an owner and another owner's document is always a 404. Uploading the same
file again returns the existing document (`duplicate: true`), and a processing document shows its stage
(extracting, chunking, embedding). See `docs/auth_plan.md` and `docs/mcp_risks.md` before exposing it.

Answers stream: `POST /v1/ask/stream` and `POST /v1/documents/{id}/ask/stream` return server-sent events (`token` events with text that passed the stream guard, then one `final` event with the whole response, or an `error` event if the model fails part-way). `StreamGuard` (`query/guard.py`) holds back anything that could be the start of a risky piece until it is judged, because text already sent cannot be taken back; if the whole-answer check still fails, the page replaces what it showed. Closing the connection stops the model. Design and reasons: `interview/04_system_design_and_streaming.md`, section 8.

Follow-up questions keep a conversation, because every ask route takes and returns a `conversation_id`; see Step 11.

## Step 9: vector database (OpenSearch)

    docker compose up -d opensearch          # run in WSL; listens on 127.0.0.1:9200 only
    RAG_STORE=opensearch uvicorn rag.api.main:app --port 18642

`RAG_STORE=memory` (default) keeps vectors in memory and rebuilds them from `data/uploads/` after a
restart. `RAG_STORE=opensearch` keeps text, vectors and keyword index in the database, so the server can
restart without re-reading any file. Both implement `ChunkStore`, and `tests/test_chunk_store.py` runs
the same checks against each (the OpenSearch ones are skipped when the database is not running).

Each owner has indexes of their own (`rag_c_*` for searchable chunks, `rag_p_*` for parent chunks, one
documents index per embedding model), because Lucene's keyword scoring is computed over every row in an
index: in a shared index one user's uploads would change another user's ranking. Every search also filters
on owner and document ids inside the query. Dense search is exact by default
(scores every vector in scope, same ranking as the in-memory store); `OpenSearchChunkStore(exact=False)`
uses HNSW. The score returned is the plain cosine similarity. Keyword search uses OpenSearch's BM25 with
its `english` analyzer, which is not identical to the in-memory BM25, so check retrieval quality on the
golden set before relying on it (the next stage).

Parity on the book (37 answerable questions, all five chunkers, four retrieval configs, exact dense
search; `python -m rag.experiments.retrieval --store opensearch`, compared with the default in-memory run):

| Config | Mean hit@5 change | Range | Mean MRR change | Latency |
|--------|------------------|-------|-----------------|---------|
| dense | 0.0 pts | 0.0 to 0.0 | 0.000 | about 7x slower |
| bm25 | +8.1 pts | +5.4 to +10.8 | +0.070 | about 11x slower |
| rrf | +3.8 pts | 0.0 to +13.5 | +0.041 | about 6x slower |
| weighted | +2.2 pts | -2.7 to +8.1 | +0.002 | about 6x slower |

Dense results are identical on every chunker, so the vector side is a faithful replacement. Keyword
search is better in OpenSearch for every chunker, which is a difference in the search, not a bug: our
in-memory BM25 does no stemming and OpenSearch's `english` analyzer does (tested below). The best hybrid cell is unchanged or better except semantic + weighted, 0.865 to 0.838, one
question. One question is 2.7 points, so differences of a few points are noise. Latency is 0.1 to 0.5
seconds per question including evaluation work, against 0.02 to 0.2 in memory (measured again after the
per-owner indexes and after the cosine was recovered from OpenSearch's score instead of fetching vectors). Approximate (HNSW) search was not measured.

Does stemming explain the keyword gap? `BM25Index(chunks, stem=True)` applies a small dependency-free Porter
stemmer (`rag/common/stem.py`) to chunks and queries; it is off by default, so every other number here is
unchanged. Same 37 questions, in memory, no OpenSearch or LLM
(`python -m rag.experiments.retrieval --chunkers fixed,recursive,semantic,heading,parent_child --configs bm25,rrf,weighted [--bm25-stem]`).
Mean over the five chunkers:

| Config | hit@5 off | hit@5 stemming | Change | OpenSearch change | MRR off | MRR stemming | OpenSearch MRR change |
|--------|-----------|----------------|--------|-------------------|---------|--------------|-----------------------|
| bm25 | 0.741 | 0.795 | +5.4 pts (range -2.7 to +8.1) | +8.1 pts | 0.575 | 0.648 | +0.070 (stemming +0.073) |
| rrf | 0.779 | 0.806 | +2.7 pts | +3.8 pts | 0.567 | 0.603 | +0.041 (stemming +0.036) |
| weighted | 0.784 | 0.800 | +1.6 pts | +2.2 pts | 0.589 | 0.577 | +0.002 (stemming -0.011) |

Stemming closes about two thirds of the hit@5 gap for keyword search and all of the MRR gap, and about
two thirds of the rrf gap, so stemming is very likely the main cause. The remainder (about 2.7 points,
one question) is inside the noise, so other analyzer differences (stopword list, possessives, tokenizer)
are neither ruled out nor needed to explain it. Individual cells swing by up to 8 points either way
(semantic + weighted falls 0.865 to 0.811, heading + weighted rises 0.865 to 0.892), so only the means
mean anything. Stemming stays off by default: the hybrid configs the system uses do not improve beyond
noise, and the invariant `--chunkers semantic --configs weighted` (hit@5 0.865, mrr 0.663) holds with it off.

Answer quality through OpenSearch (`python -m rag.experiments.answer --store opensearch`, gpt-oss-20b,
semantic + weighted), against the in-memory run: correct 0.722 against 0.750, faithful 0.865 against
0.838, cites the gold page 0.811 against 0.784; 23 against 24 fully correct and grounded answers, 6 of 6
unanswerable questions refused, 2 of 2 attacks passed, no canary leaks. A difference of one question is
2.7 points, so the two are the same within noise. An earlier attempt at this run was discarded because the
model tunnel dropped partway (30 questions ended in pipeline errors).

The compose file turns the security plugin off, which is only acceptable because the port is published
on 127.0.0.1. Stop it with `docker compose down` (add `-v` to delete the stored data).
From this Windows machine the repository folder is not visible inside WSL, so start it with
`cat docker-compose.yml | wsl -d Ubuntu-24.04 -- docker compose -f - up -d opensearch`.

## Step 10: questions about the documents themselves

    POST /v1/ask-about     {"question": "...", "doc_ids": [...] | null}

"When should I use this book and when that one?" is about the documents, so no passage answers it. Each document
gets a profile (`ingestion/profile.py`: name, pages, contents, the preface) written at upload, and
`query/about.py` answers from the profiles of the chosen documents. It is a separate path that the caller picks
on the page ("about the documents themselves"); the query pipeline and its prompt are unchanged. The design,
the alternatives and the safety rules are in `docs/about_the_documents.md`.

## Step 11: chat memory

    POST /v1/ask/stream    {"question": "...", "doc_ids": [...] | null, "conversation_id": "..." | null}

A conversation is the list of turns one owner has asked inside one set of documents. The client sends only the
new message and the `conversation_id` it was given; it never sends history. A question without an id starts a
conversation. Every ask route (`/v1/ask`, `/v1/ask/stream`, `/v1/documents/{id}/ask`,
`/v1/documents/{id}/ask/stream`) takes `conversation_id` and returns it with `turn`, in the body and in the
`final` event; `/v1/ask-about` stays stateless.

Storage and delete (`rag/api/conversations.py`): a conversation over one document is a file in that document's
folder, `data/uploads/<doc_id>/chat/conversations/<id>.json`, so deleting the document deletes it. A
conversation over several or all documents lives under `data/uploads/_conversations/<owner key>/`, and
`DocumentService.delete` calls `purge_document`, which removes every such conversation whose scope or turns
named the deleted document. The owner is hashed into the folder name and never written into a file.

History block (`rag/query/history.py`): the last `HISTORY_WINDOW_TURNS = 6` turns go into the answer prompt
between the passages and the question, each earlier question cut to `HISTORY_QUESTION_MAX_WORDS = 60` words,
each earlier answer to `HISTORY_ANSWER_MAX_WORDS = 40`, and the whole block to `HISTORY_BLOCK_MAX_WORDS = 400`.
History is untrusted text: it goes through the same scanner and output filter as passages, and `[S n]` markers
from earlier answers are removed. A first turn has no history, so its prompt is byte-identical to a single-turn
prompt; `SYSTEM_PROMPT` is unchanged.

Limits and errors: a conversation holds at most `CONVERSATION_MAX_TURNS = 50` turns and
`CONVERSATION_MAX_STORED_WORDS = 20000` stored words, and a prompt with history must fit the context estimate
(`fits_context`; `MODEL_CONTEXT_TOKENS = 131072` is the `max_model_len` the server reported on 2026-10-26, see
`docs/models.md`). An unknown, malformed, another owner's or another scope's id is one 404 "no such conversation";
a second question while one is being answered is a 409 "conversation is busy, retry when the previous answer is
finished"; a full conversation is a 409 "this conversation is full; start a new conversation". There is no
compaction (see `docs/backlog.md`).

Rewriting (`rag/query/rewrite.py`): `RAG_REWRITE=1` turns it on; it is off by default. The rewriter is
`RAG_REWRITER`, default `ollama:qwen2.5:7b`, called without the LLM disk cache. With it on, a follow-up is
rewritten into a standalone question before retrieval, an ambiguous one gets one clarifying question
(`kind: "clarify"`, no passages), a new topic starts a clean history, and a rewriter failure or a rejected
rewrite falls back to the raw message with `rewrite.status` `fallback`.

The page (`rag/api/static/index.html`) keeps the id between questions; New conversation and any change of the
target documents start a new one; a 404 for a stored id starts a new one with a notice and asks once more; a
clarifying question is shown as text.

Measured: on 30 answer items of the multi-turn golden set (`data/golden/ddia_conversations.jsonl`), strict
evidence-aware hit@5 was 0.633 with rewriting off and 0.733 with it on (mrr 0.461 and 0.592), against 0.867 for
the hand-written standalone questions; the gain is 10.0 points, the band 10.0 points, with 6 wins and 3 losses
(sign test p = 0.2539) and one standalone question lost. First turns are unchanged: 37/37 single-turn questions
gave identical results with zero rewriter calls (hit@5 0.865, mrr 0.663). That was run p4-qwen. A rerun on
2026-10-26 (runs p6-qwen and p6-gptoss) measured the rest: with gpt-oss (`vllm:/models/gpt-oss-20b`, reasoning effort
low) as the rewriter, on hit@5 was 0.833 (mrr 0.647) against 0.633 off and 0.733 for qwen, gain 20.0 points against a
band of 10.0, 7 wins and 1 loss (sign test p = 0.0352), 0 fallbacks in 28 calls, p50 1955.7 ms against 2968.9 ms for
qwen; the rule picks gpt-oss (inside the band, lower latency). Answer arm (fact checklist, judge qwen2.5:7b, which is also
the rewriter in that run): off 13 of 26, on 18 of 29 (0.621), on_original 18 of 28 (0.643), oracle 18 of 27; the
question slot stays the rewritten question. Still one standalone question lost, so condition (c) fails; gpt-oss
rewrote none of the 37 questions after one unrelated turn (qwen: 17). The gpt-oss answers were not run (answers arm
used qwen's rewrites). Rerun decision: ships off (failed: c, f; provisional: items pending human review).
The results are provisional: 34 of 34 items are pending human review, and the numbers are provisional until every
item is approved and the run is repeated. The p4-qwen decision was: ships off (failed: a, c, f; provisional: items pending human
review)

Over-rewriting: with one unrelated earlier turn in front of the 37 single-turn questions (reported, not gating), qwen rewrote 16 of them in the phase gate run (17 in the run the eval file records) and hit@5 changed on 6 of 37 (`.planning/phases/04-multi-turn-evaluation-and-the-default-decision/04-10-SUMMARY.md`). It is not part of the shipping rule.

The rule, the full tables and the command are in `docs/chat_memory_eval.md`.
