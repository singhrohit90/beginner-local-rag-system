"""Static and behaviour tests for the chat page's conversation handling.

The behaviour tests run the page's real script in node (tests/page_harness.js) against a fake DOM and a stubbed
fetch, so they need no browser, model or network; like the page syntax test, they skip when node is missing.
"""
import json
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any, Dict

import pytest

from tests.test_api import make_client

HARNESS = Path(__file__).with_name("page_harness.js")
SERVER_STRINGS = {  # the three conversation bodies guarded() in rag/api/main.py returns
    "gone": "no such conversation",
    "full": "this conversation is full; start a new conversation",
    "busy": "conversation is busy, retry when the previous answer is finished",
}
A_ID, B_ID, C_ID, D_ID = "a" * 32, "b" * 32, "c" * 32, "d" * 32


def page_text(tmp_path) -> str:
    """The page under test: the served page, or the file named by PAGE_UNDER_TEST.

    PAGE_UNDER_TEST is test-only. It lets the fail-first proof run these tests against an older page kept in a
    scratch file, without ever putting that page into the working tree or the index."""
    override = os.environ.get("PAGE_UNDER_TEST")
    if override:
        text = Path(override).read_text(encoding="utf-8")
    else:
        client, _ = make_client(tmp_path)
        text = client.get("/").text
    return text.replace("\r\n", "\n")  # the checkout may have CRLF line ends


def script_text(tmp_path) -> str:
    return re.search(r"<script>(.*)</script>", page_text(tmp_path), re.S).group(1)


def run_harness(tmp_path, scenario: str) -> Dict[str, Any]:
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    run = subprocess.run([node, str(HARNESS), scenario, json.dumps(SERVER_STRINGS)], input=script_text(tmp_path),
                         capture_output=True, text=True, encoding="utf-8", timeout=120)
    assert run.returncode == 0, run.stderr
    out = json.loads(run.stdout.strip().splitlines()[-1])
    assert out["ok"], out.get("error")
    return out["obs"]


def test_a_follow_up_sends_the_id_the_first_answer_returned(tmp_path):
    obs = run_harness(tmp_path, "follow_up")
    bodies = obs["askBodies"]
    assert len(bodies) == 2
    assert set(bodies[0]) == {"question", "doc_ids", "config"}
    assert set(bodies[1]) == {"question", "doc_ids", "config", "conversation_id"}
    assert bodies[1]["conversation_id"] == A_ID
    assert bodies[0]["doc_ids"] is None  # scope "all my documents"
    assert obs["conversationId"] == A_ID
    assert "How does replication survive a node failure?" in obs["logText"]
    assert "and what about its drawbacks?" in obs["logText"]
    assert obs["errorText"] == ""


def test_new_conversation_clears_the_log_and_the_next_question_has_no_id(tmp_path):
    obs = run_harness(tmp_path, "new_conversation")
    assert obs["afterAsk"] == A_ID
    assert obs["afterReset"]["id"] is None
    assert obs["afterReset"]["logText"] == ""
    assert obs["afterReset"]["detailText"] == "Click an answer to see its passages and stage timings."
    assert len(obs["askBodies"]) == 2 and "conversation_id" not in obs["askBodies"][1]
    assert obs["conversationId"] == B_ID


def test_each_target_change_drops_the_id_and_a_highlight_does_not(tmp_path):
    steps = run_harness(tmp_path, "target_change")["steps"]
    expected = {
        "asked_all": (A_ID, False),
        "highlight_all": (A_ID, False),  # under "all my documents" a row click only highlights
        "scope_change": (None, True),
        "asked_one": (B_ID, False),
        "same_doc_one": (B_ID, False),
        "other_doc_one": (None, True),
        "asked_checked": (C_ID, False),
        "checkbox_checked": (None, True),
        "asked_before_delete": (D_ID, False),
        "deleted_target": (None, True),
    }
    assert {name: (s["id"], s["logEmpty"]) for name, s in steps.items()} == expected


def test_a_stale_id_starts_a_new_conversation_with_one_resend(tmp_path):
    obs = run_harness(tmp_path, "stale_404")
    bodies = obs["askBodies"]
    assert len(bodies) == 2
    assert bodies[0]["conversation_id"] == A_ID
    assert "conversation_id" not in bodies[1] and bodies[1]["question"] == bodies[0]["question"]
    assert "Started a new conversation (the previous one is no longer available)." in obs["logText"]
    assert obs["errorText"] == ""
    assert obs["conversationId"] == B_ID


def test_another_404_is_an_ordinary_error_without_a_retry(tmp_path):
    obs = run_harness(tmp_path, "other_404")
    assert len(obs["askBodies"]) == 1 and obs["askBodies"][0]["conversation_id"] == A_ID
    assert "404: no such document" in obs["errorText"]
    assert "no answer" in obs["logText"]
    assert obs["conversationId"] == A_ID
    assert "Started a new conversation" not in obs["logText"]


def test_conversation_conflicts_read_as_sentences_and_keep_the_id(tmp_path):
    obs = run_harness(tmp_path, "conflict_409")
    full, busy = obs["full"], obs["busy"]
    assert len(full["askBodies"]) == 1 and full["askBodies"][0]["conversation_id"] == A_ID
    assert SERVER_STRINGS["full"] + " Use the New conversation button." in full["errorText"]
    assert "409:" not in full["errorText"]
    assert full["conversationId"] == A_ID and full["sendDisabled"] is False
    assert len(busy["askBodies"]) == 2  # the busy answer is not retried
    assert SERVER_STRINGS["busy"] in busy["errorText"] and "409:" not in busy["errorText"]
    assert busy["conversationId"] == A_ID and busy["sendDisabled"] is False


def test_a_clarifying_question_shows_markup_as_text(tmp_path):
    obs = run_harness(tmp_path, "clarify")
    shown, after = obs["shown"], obs["after"]
    assert "Do you mean <b>x</b> or the other one?" in shown["logText"]
    assert "clarifying question" in shown["logText"]
    assert "B" not in shown["logTags"]  # the tag stayed text; no element was made from it
    assert shown["detailText"] == "A clarifying question: no passages were retrieved for it."
    assert "Stages" not in shown["detailText"] and "Passages sent to the model" not in shown["detailText"]
    assert shown["conversationId"] == A_ID
    assert after["askBodies"][1]["conversation_id"] == A_ID


def test_a_superseded_ask_is_aborted_and_cannot_bring_its_id_back(tmp_path):
    obs = run_harness(tmp_path, "superseded")
    assert obs["abortedAtReset"] is True
    assert obs["conversationId"] is None
    assert obs["logText"] == "" and obs["errorText"] == ""
    assert obs["sendDisabled"] is False
    assert len(obs["askBodies"]) == 1


def test_the_page_declares_one_conversation_id_and_sends_it_only_when_set(tmp_path):
    page = page_text(tmp_path)
    assert page.count("let conversationId = null, epoch = 0, inflight = null;") == 1
    assert "if (conversationId) body.conversation_id = conversationId;" in page
    assert "conversationId = r.conversation_id" in page
    for stored in ("localStorage", "sessionStorage", "document.cookie"):
        assert stored not in page
    assert all("conversation" not in line for line in page.splitlines() if "/v1/ask-about" in line)


def test_the_new_conversation_button_does_not_submit_and_sits_before_ask(tmp_path):
    page = page_text(tmp_path)
    assert '<button type="button" id="newconv"' in page
    assert (page.index('id="question"') < page.index('id="scope"') < page.index('id="config"')
            < page.index('id="newconv"') < page.index('id="send"'))
    assert '$("newconv").onclick' in page


def test_every_target_change_resets_the_conversation(tmp_path):
    page = page_text(tmp_path)

    def cut(start: str, end: str) -> str:
        at = page.index(start)
        return page[at:page.index(end, at)]

    assert page.count("resetConversation(") == 7  # the definition and six call sites
    scope_line = next(line for line in page.splitlines() if '$("scope").onchange' in line)
    assert "resetConversation(" in scope_line
    select = cut("function select(", "function scopeLabel")
    assert "resetConversation(" in select and '$("scope").value === "one"' in select
    pick = cut("pick.onclick", "node.prepend(pick)")
    assert "resetConversation(" in pick and '$("scope").value === "checked"' in pick
    delete = cut("del.onclick", 'node.append(el("div", {}, del))')
    assert delete.index("targets()") < delete.index("await") < delete.index("resetConversation(")
    upload = cut('$("upload").onsubmit', "async function streamAsk")
    assert upload.index("resetConversation(") < upload.index("selected = d.id")


def test_a_stale_id_is_retried_once_and_other_errors_are_not(tmp_path):
    page = page_text(tmp_path)
    assert 'const CONV_GONE = "no such conversation";' in page
    assert "sent && err.status === 404 && err.detail === CONV_GONE" in page
    assert page.count("Started a new conversation (the previous one is no longer available).") == 1
    at = page.index("function askContent(")
    ask_content = page[at:page.index("\n}\n", at)]
    assert ask_content.count("streamAsk(") == 2 and "delete body.conversation_id;" in ask_content


def test_a_running_ask_can_be_cancelled(tmp_path):
    page = page_text(tmp_path)
    assert page.count("new AbortController") == 1
    at = page.index("async function streamAsk")
    assert "signal" in page[at:page.index("getReader", at)]
    assert "inflight.abort()" in page
    assert "if (mine !== epoch) return;" in page


def test_a_clarifying_question_is_labelled_and_has_no_passages_panel(tmp_path):
    page = page_text(tmp_path)
    assert 'r.kind === "clarify"' in page
    assert "clarifying question" in page
    assert "function detailClarify()" in page


def test_the_page_builds_no_markup_from_text(tmp_path):
    page = page_text(tmp_path)
    assert page.count("innerHTML") == 1 and "innerHTML" not in page.replace("never innerHTML", "")
    for markup in ("outerHTML", "insertAdjacentHTML", "document.write"):
        assert markup not in page
    assert page.count("</script>") == 1
    # the strings this phase added reach the DOM through el() and text nodes
    assert 'msg.before(el("div", { class: "meta" }, note))' in page
    assert 'el("small", { class: "meta" }, "clarifying question")' in page


def test_the_page_matches_the_server_conversation_errors(tmp_path):
    main = (Path(__file__).resolve().parent.parent / "rag" / "api" / "main.py").read_text(encoding="utf-8")
    for text in SERVER_STRINGS.values():
        assert text in main
    page = page_text(tmp_path)
    for text in ("no such conversation", "conversation is full", "conversation is busy"):
        assert text in page


# ---- the answer parser: code boxes and citations (blocks first, then inline) -----------------------------

def test_the_answer_parser_passes_its_checks_and_stays_linear(tmp_path):
    obs = run_harness(tmp_path, "parser")
    assert obs["failures"] == []
    assert obs["passed"] == 12  # the twelve checks of the prototype
    assert obs["inputs"] == 14 and obs["slowest"]["ms"] < 3000, obs["slowest"]  # 14 crafted 200 KB inputs; the prototype's worst was 74 ms


# ---- the answer drawn as blocks: code boxes, and nothing interactive made from the model's text -------------

DRAWN_TAGS = {"DIV", "SPAN", "BR", "SMALL", "STRONG", "CODE", "PRE", "BUTTON"}
WGET = "wget https://example.test/hbase.tar.gz\ntar xzf hbase.tar.gz"


def test_an_answer_shows_code_in_a_box_with_a_copy_button(tmp_path):
    obs = run_harness(tmp_path, "markdown_answer")
    bash, sh, hidden = obs["boxes"]
    assert bash["label"] == "bash" and bash["pre"] == WGET and bash["buttons"] == ["Copy"]
    assert bash["foot"] == "Source: [S1]"  # the citation after the closing fence moved to the box
    assert bash["tabIndex"] == 0 and bash["role"] == "region" and bash["ariaLabel"] == "bash code"
    assert sh["label"] == "sh" and sh["pre"] == "ls -l"  # the fence inside a numbered list lost its indent
    assert obs["marks"] == ["1. ", "2. "]  # a list split by a box does not restart at 1
    assert hidden["label"] == "code" and hidden["buttons"] == [] and "Contains hidden characters" in hidden["headText"]
    assert obs["copyCount"] == 2 and obs["clipboard"] == [WGET]  # the code only, with no final line break
    assert obs["strong"] == ["Install HBase", "start", "bold [S3]"] and "x --y" in obs["inlineCode"]
    assert set(obs["tags"]) <= DRAWN_TAGS and obs["violations"] == []


def _without_markers(text: str) -> str:
    return re.sub(r"[\s*`]", "", text)


def _is_subsequence(small: str, big: str) -> bool:
    it = iter(big)
    return all(ch in it for ch in small)


def test_a_half_streamed_answer_never_loses_text_or_breaks_the_page(tmp_path):
    obs = run_harness(tmp_path, "half_stream")
    steps = obs["steps"]
    assert len(steps) > 100
    closing = steps[-1]["prefix"].index("```  [S1]") + len("```  [S1]")
    for step in steps:
        prefix = step["prefix"]
        assert _is_subsequence(_without_markers(prefix), _without_markers(step["text"])), prefix  # no character lost
        assert set(step["tags"]) <= DRAWN_TAGS and step["violations"] == [], prefix
        assert step["copyCount"] <= 1
        if "```" in prefix and prefix.count("```") == 1:
            assert step["boxes"] == 1 and step["copyCount"] == 0, prefix  # an open fence is a box with no Copy yet
        if len(prefix) >= closing:
            assert step["boxes"] == 1 and step["copyCount"] == 1, prefix
    assert [b["label"] for b in obs["done"]] == ["bash"] and obs["done"][0]["buttons"] == ["Copy"]
    cut = obs["cut"]  # a fence never closed: still a box, Copy and a note once the answer is final
    assert cut["copyCount"] == 1 and len(cut["boxes"]) == 1 and cut["boxes"][0]["pre"] == "ls -l"
    assert "This code block was not closed" in cut["boxes"][0]["foot"]
    assert obs["error"] == ""


def test_a_hostile_answer_makes_no_element_link_or_handler(tmp_path):
    obs = run_harness(tmp_path, "hostile_answer")
    for shown in (obs["during"], obs):
        assert set(shown["tags"]) <= DRAWN_TAGS, shown["tags"]
        assert shown["violations"] == []  # no href, src or on... string on any node
        for literal in ("<img src=x onerror=alert(1)>", "[click](javascript:alert(1))", "[S1](javascript:alert(1))",
                        "htt**ps**://evil.test", "<img onerror=alert(1)>", "<script>alert(1)</script>"):
            assert literal in shown["text"], literal
        assert shown["text"].count("https://evil.test") == 1  # the split URL was not put back together
    assert obs["during"]["buttons"] == []  # while streaming there are no sources, so a citation is not pressable
    # Copy, the answer's "Show sources" and the one citation that names a source; [S9] and [S1](...) are text
    assert sorted(obs["buttons"]) == ["Copy", "Show sources", "[S1]"]
    assert obs["error"] == ""
    # the same strings as a file name and as passage text: shown as text in the panel, and nothing made from them
    panel = obs["panel"]
    assert panel["violations"] == [] and not {"IMG", "SCRIPT", "A", "IFRAME"} & set(panel["tags"])
    assert panel["text"].count("<img src=x onerror=alert(1)>") == 2 and "<script>alert(1)</script>" in panel["text"]


def test_the_source_card_links_to_the_pdf_only_for_a_checked_id_and_page(tmp_path):
    obs = run_harness(tmp_path, "pdf_link")
    assert obs["cardCount"] == 13
    assert obs["links"] == [{"text": "Open PDF at page 539", "href": "/v1/documents/0123456789ab/source#page=539",
                             "target": "_blank", "rel": "noopener noreferrer"}]  # the 12 hostile or malformed cards get none
    for link in obs["links"]:
        assert re.fullmatch(r"/v1/documents/[0-9a-f]{12}/source#page=[1-9]\d*", link["href"])
    assert "A" not in obs["log"]["tags"] and obs["violations"] == []


def test_the_log_follows_the_stream_only_while_the_reader_is_at_its_end(tmp_path):
    obs = run_harness(tmp_path, "scroll_follow")
    assert obs["hasHandler"]
    assert obs["atEnd"] == {"atBottom": True, "jumpHidden": True}  # the log itself is moved to its end
    assert obs["offeredAtOnce"] is False  # C15: the button shows when the reader scrolls up, not only when text next arrives
    assert obs["scrolledUp"]["scrollTop"] == 100 and obs["scrolledUp"]["scrolls"] == 0
    assert obs["scrolledUp"]["jumpHidden"] is False  # text still arrives
    assert obs["scrolledUp"]["text"].endswith("abcd")
    assert obs["afterGrowth"] == {"atBottom": True}  # a long block arriving does not stop the following
    assert obs["afterJump"] == {"scrolled": True, "jumpHidden": True}
    assert obs["final"]["scrolls"] == 0  # the finished answer does not pull a reader who scrolled up back down
    assert obs["newQuestion"] == {"atBottom": True, "jumpHidden": True}  # a new question follows again


def test_scrolling_back_to_the_end_resumes_following_when_the_layout_shifts(tmp_path):  # B2
    obs = run_harness(tmp_path, "scroll_resume")
    assert obs["scrolledUp"] == {"following": False, "jumpHidden": False}
    # reaching the end hides the button, the log grows 37 px and scrollTop is clamped down: still the reader at the end
    assert obs["backAtEnd"] == {"following": True, "jumpHidden": True, "atEnd": True}
    assert obs["afterToken"] == {"following": True, "jumpHidden": True, "atEnd": True}
    assert obs["afterErrorRemoved"]["following"] is True and obs["afterErrorRemoved"]["jumpHidden"] is True


def test_the_jump_button_overlays_the_log_so_showing_it_never_resizes_the_log(tmp_path):  # B2
    css = style_text(tmp_path)
    assert re.search(r"#jump\s*\{[^}]*position:\s*(absolute|fixed)", css)
    assert re.search(r'<div id="logwrap">\s*<div id="log"></div>\s*<button[^>]*id="jump"', page_text(tmp_path))


def test_a_narrow_window_is_followed_by_scrolling_the_window(tmp_path):  # B1, B9
    obs = run_harness(tmp_path, "scroll_window")
    assert obs["following"] == {"scrollY": 1200, "jumpHidden": True}  # the log's end (2000) at the window's foot (800)
    assert obs["scrolledUp"] == {"scrollY": 400, "jumpHidden": False}  # stays where the reader is; the way back is offered
    assert obs["afterJump"] == {"scrollY": 1600, "jumpHidden": True, "focusIsQuestion": True}  # the button hid itself: focus moves on
    assert obs["resumed"] == {"scrollY": 2000, "jumpHidden": True}


def test_a_finished_answer_leaves_a_following_reader_at_the_end(tmp_path):  # B3
    obs = run_harness(tmp_path, "scroll_final")
    for key in ("tall", "tallFailed"):
        assert obs[key] == {"atEnd": True, "scrolls": 0, "jumpHidden": True}, key  # no jump back to the first line
    for key in ("short", "shortFailed"):
        assert obs[key] == {"atEnd": True, "scrolls": 1, "jumpHidden": True}, key  # it fits: brought fully into view


def test_an_answer_is_announced_once_and_sources_and_documents_work_by_keyboard(tmp_path):
    obs = run_harness(tmp_path, "keyboard_access")
    assert obs["whileStreaming"] == "" and obs["afterFinal"] == obs["afterSecond"] == "Answer ready"
    assert obs["liveInsideLog"] == 0  # the streamed text is not a live region
    assert obs["answerCount"] == 2 and obs["showCounts"] == [1, 1] and obs["types"] == ["button", "button"]
    assert "PASSAGE-TWO" in obs["panelBefore"] and "PASSAGE-TWO" not in obs["panelAfter"] and "PASSAGE-ONE" in obs["panelAfter"]
    assert obs["focus"] is True and obs["firstSelected"] is True
    assert obs["docButtons"] == [[{"tag": "BUTTON", "type": "button", "text": "a.pdf"}], [{"tag": "BUTTON", "type": "button", "text": "b.pdf"}]]
    assert obs["selectedRow"] == [False, True] and obs["focusIsNameButton"] is True  # a redraw keeps the focus


def test_show_sources_opens_cards_with_a_way_back_to_its_button(tmp_path):  # B8
    obs = run_harness(tmp_path, "keyboard_access")
    assert obs["backCount"] == 1 and obs["backFocusIsShowButton"] is True


def test_a_list_redraw_keeps_the_focus_on_the_document_name(tmp_path):  # B4
    obs = run_harness(tmp_path, "focus_survives_refresh")
    assert obs == {"replaced": True, "focusIsNewButton": True, "focusText": "b.pdf", "questionKeepsFocus": True}


def test_the_status_light_is_a_real_button(tmp_path):  # B5
    page = page_text(tmp_path)
    assert re.search(r'<button type="button" id="status"', page)
    assert 'id="status" tabindex' not in page and '<span id="status"' not in page
    assert re.search(r"#status\s*\{[^}]*background:\s*none", style_text(tmp_path))  # it keeps the look of a plain label


def test_a_failed_question_is_announced(tmp_path):  # B10
    obs = run_harness(tmp_path, "other_404")
    assert obs["liveText"] == "No answer: the question failed"


def test_the_page_has_a_polite_live_region_a_hidden_jump_button_and_focus_styles(tmp_path):
    page = page_text(tmp_path)
    assert re.search(r'<div id="live"[^>]*aria-live="polite"', page)
    assert re.search(r'<button[^>]*id="jump"[^>]*hidden[^>]*>Jump to latest</button>', page)
    for selector in ("a:focus-visible", "summary:focus-visible", "textarea:focus-visible", "select:focus-visible", "#detail:focus-visible"):
        assert selector in page, selector


def test_a_citation_is_a_button_only_for_a_source_of_the_same_answer(tmp_path):
    obs = run_harness(tmp_path, "citations")
    # streaming: styled text, and the panel does not show the previous answer's sources under the new question
    assert obs["streaming"]["buttons"] == 0 and obs["streaming"]["spans"] == ["[S1]"]
    assert obs["streaming"]["panel"] == "Sources appear when the answer is complete."
    first = obs["afterFirst"]
    # "[ S1 ]" and the footer's "[S2, S1]" count as citations; [S9] names nothing, so it stays text
    assert [b["text"] for b in first["buttons"]] == ["[S1]", "[S2]", "[S1]"]
    assert first["buttons"][0]["title"] == "Source S1: one.pdf, PDF pages 539-540" == first["buttons"][0]["aria"]
    assert "[S9]" in first["text"] and first["violations"] == []
    panel = first["panel"]
    assert "cited: S1, S2" in panel["text"]  # read by the page's parser; the server's own list for this answer was empty
    assert [c["cited"] for c in panel["cards"]] == [True, True, False]
    assert panel["cards"][2]["folded"] and not panel["cards"][0]["folded"]  # not cited: folded; cited: open
    assert "Also sent to the model, not cited (1)" in panel["summaries"] and "Pipeline details" in panel["summaries"]
    assert all("one.pdf" in c["text"] for c in panel["cards"])  # the document name is always shown
    # a second answer has its own sources
    assert obs["afterSecond"]["buttons"] == ["[S1]"] and "PASSAGE TWO-S1" in obs["afterSecond"]["panel"]["text"]
    # S1 of the first answer, pressed after the second was asked, opens the first answer's S1
    opened = obs["opened"]
    assert "PASSAGE ONE-S1" in opened["panel"]["text"] and "PASSAGE TWO" not in opened["panel"]["text"]
    assert opened["panel"]["cards"][0]["hl"] and "PASSAGE ONE-S1" in opened["focusedText"]
    assert opened["msg1Selected"] and not opened["msg2Selected"]
    assert opened["panel"]["backButtons"] == 3 and obs["backToButton"] is True


# ---- second review of the parser and the code box (findings A3-A12) ----------------------------------------

@pytest.fixture(scope="module")
def parser_fixes(tmp_path_factory):
    return run_harness(tmp_path_factory.mktemp("parser_fixes"), "parser_fixes")


@pytest.fixture(scope="module")
def box_fixes(tmp_path_factory):
    return run_harness(tmp_path_factory.mktemp("box_fixes"), "box_fixes")


def style_text(tmp_path) -> str:
    return re.search(r"<style>([\s\S]*?)</style>", page_text(tmp_path)).group(1)


def test_a_fence_after_a_list_marker_or_after_text_opens_a_box_and_its_closer_closes_it(parser_fixes):  # A3
    for key, cite in (("listFence", "S1"), ("inlineFence", "S2")):
        got = parser_fixes[key]
        assert got["kinds"].endswith("code,para"), got  # the text after the closing fence is prose again
        code = next(b for b in got["blocks"] if b["type"] == "code")
        assert code["lang"] == "bash" and code["code"] == "ls -l" and code["closed"] is True
        assert got["cited"] == [cite]  # the citation after the box is counted
    assert parser_fixes["listFence"]["kinds"] == "para,item,code,para"
    assert parser_fixes["proseTicks"] == {"kinds": "para", "cited": ["S1"]}  # a bare "```" in a sentence is not a fence


def test_a_closing_fence_may_carry_citations_and_punctuation(parser_fixes):  # A7
    for tail, got in parser_fixes["closers"].items():
        assert got["closed"] is True and got["kinds"] == "code,para", tail
        assert got["code"] == "ls", tail
    assert parser_fixes["closers"]["```    [S1]"]["cites"] == "[S1]"
    assert parser_fixes["closers"]["``` ([S1])"]["cites"] == "[S1]"
    assert parser_fixes["closers"]["```."]["cites"] == ""
    for odd in ("```\u00a0\u00a0[S1]\u00a0\u00a0", "```\u2009[S1]\u3000"):  # C14: no-break, thin and wide spaces are spaces
        assert parser_fixes["closers"][odd]["cites"] == "[S1]", odd


def test_an_opening_fence_keeps_its_language_and_moves_citations_out_of_the_code(parser_fixes):  # A8
    cites, words = parser_fixes["openCites"], parser_fixes["openWords"]
    assert cites["lang"] == "bash" and cites["code"] == "ls" and cites["cites"] == "[S1]"
    assert parser_fixes["openCitesCounted"] == ["S1"]
    assert words["lang"] == "bash" and words["code"] == "ls" and words["note"] == "fast and loose"


def test_a_stray_backtick_does_not_hide_a_citation(parser_fixes):  # A9
    assert parser_fixes["strayTick"] == {"cited": ["S1"], "codes": ["q"]}


def test_a_nested_list_indented_with_tabs_is_drawn_nested(parser_fixes):  # A10
    assert parser_fixes["tabDepths"] == [0, 2, 3]


def test_more_invisible_characters_are_flagged(parser_fixes):  # A5
    assert parser_fixes["hidden"] == [True] * 11 and parser_fixes["plain"] is False


def test_a_fence_pattern_is_not_quadratic_on_a_long_run_of_spaces(tmp_path):  # A6
    obs = run_harness(tmp_path, "parser")
    assert obs["quadMs"] < 300, obs["quadMs"]


def test_copy_takes_no_trailing_whitespace_and_announces_what_happened(box_fixes):  # A4, A12
    assert box_fixes["pre"] == "rm -r build"
    assert box_fixes["clipboard"] == ["rm -r build"]  # a paste must not run by itself
    assert box_fixes["ariaBefore"] == "Copy sh code"
    assert box_fixes["copiedText"] == "Copied" == box_fixes["copiedAria"]
    assert box_fixes["fallbackText"] == "Press Ctrl+C" == box_fixes["fallbackAria"]


def test_an_about_answer_cites_profiles_by_their_d_labels(tmp_path):  # A1
    obs = run_harness(tmp_path, "about")
    assert [b["text"] for b in obs["buttons"]] == ["[D1]", "[D2]", "[D2]"]  # [D9] names no profile: text; the footer's [D2] counts
    assert obs["buttons"][0]["title"] == "Source D1: one.pdf"
    assert "[D9]" in obs["text"]
    assert "cited: D1, D2" in obs["panelHead"] and "none" not in obs["panelHead"]
    assert [c["cited"] for c in obs["cards"]] == [True, True, False]
    assert [c["hl"] for c in obs["afterClick"]["cards"]] == [True, False, False]  # the button opens and marks its profile
    assert "OPENING-D1" in obs["afterClick"]["focused"]


def test_the_dark_mode_and_highlight_rules_come_after_the_rules_they_override(tmp_path):  # A2
    css = style_text(tmp_path)
    base = css.index("button.primary { background: var(--accent); color: #fff")
    dark = css.index("button.primary { color: #14171d")
    assert dark > base and css.rindex("prefers-color-scheme: dark", 0, dark) > base  # inside a dark-mode block that follows it
    assert css.index(".passage.hl") > css.index(".passage.cited")  # equal specificity: the later rule wins


def test_a_failed_answer_keeps_its_error_lines_apart(box_fixes, tmp_path):  # A11
    assert box_fixes["errText"] == ["500: first line\nsecond line"]
    assert re.search(r"\.a \.errtext\s*\{[^}]*white-space:\s*pre-wrap", style_text(tmp_path))


# ---- third review: scroll, focus and Ask while streaming (findings C1, C2, C4, C6) --------------------------

def test_a_reader_below_the_log_in_a_narrow_window_is_not_pulled_back_up(tmp_path):  # C1
    obs = run_harness(tmp_path, "scroll_below")
    assert obs["following"] == 1200
    assert obs["below"] == 1700  # the window never scrolls backwards to the log's end
    assert obs["up"] == 400  # and scrolling up still stops the following


def test_the_pages_own_focus_calls_never_scroll_the_window(tmp_path):  # C2
    obs = run_harness(tmp_path, "focus_options")
    prevent = {"preventScroll": True}
    assert obs["refresh"] == [prevent]
    assert obs["nameClick"] and all(o == prevent for o in obs["nameClick"])
    assert obs["jump"] == [prevent]
    assert obs["afterAnswer"] == [prevent]


def test_a_redraw_keeps_the_focus_on_a_checkbox_or_a_delete_button(tmp_path):  # C6
    obs = run_harness(tmp_path, "focus_options")
    assert obs["checkbox"] == {"replaced": True, "kept": True, "options": [{"preventScroll": True}]}
    assert obs["delete"] == {"replaced": True, "kept": True, "options": [{"preventScroll": True}]}
    assert obs["none"] == 0


def test_ask_stays_off_while_an_answer_streams(tmp_path):  # C4
    obs = run_harness(tmp_path, "send_while_streaming")
    assert obs == {"atStart": True, "afterRedraw": True, "afterAnswer": False}


# ---- third review: parser and code box (findings C3, C5, C8, C9) ---------------------------------------------

def test_a_code_box_is_not_quadratic_on_a_long_run_of_spaces_before_text(tmp_path):  # C3
    obs = run_harness(tmp_path, "box_timing")
    assert obs["ms"] < 300, obs["ms"]  # the regex version took 15.7 s at 100,000 spaces


def test_the_lead_in_test_skips_a_long_run_of_marks_in_one_pass(tmp_path):  # C5
    assert run_harness(tmp_path, "parser")["marksMs"] < 300


def test_a_bold_lead_in_ending_in_a_colon_still_opens_a_box(parser_fixes):  # C5
    got = parser_fixes["boldLead"]
    assert got["kinds"] == "para,code,para"
    code = got["blocks"][1]
    assert code["lang"] == "bash" and code["code"] == "ls" and code["closed"] is True
    assert got["cited"] == ["S1"]
    assert parser_fixes["boldLeadNoColon"] == "para"  # no colon: a fence in the middle of a sentence stays text


def test_only_a_known_language_name_is_a_language(parser_fixes):  # C8
    block = parser_fixes["importFence"]
    assert block["lang"] == "" and block["note"] == "" and block["code"] == "import os\nprint(os.sep)"
    assert parser_fixes["knownLangs"] == ["Python", "bash", "ps1", "Dockerfile", "md", "cpp"]
    assert parser_fixes["unknownLang"]["lang"] == "" and parser_fixes["unknownLang"]["code"] == "foo\nx"


def test_an_ordinary_emoji_is_not_a_hidden_character_but_a_lone_selector_is(tmp_path):  # C9
    obs = run_harness(tmp_path, "emoji_box")
    assert obs["emoji"]["buttons"] == ["Copy"] and "hidden" not in obs["emoji"]["headText"]
    for name in ("lone", "zero", "twice"):
        assert obs[name]["buttons"] == [] and "Contains hidden characters" in obs[name]["headText"], name


# ---- third review: the sources panel and the status light (findings C10, C11) --------------------------------

def test_a_profile_card_has_a_way_back_to_the_citation_that_opened_it(tmp_path):  # C10
    obs = run_harness(tmp_path, "about")
    assert obs["backCount"] == 3 and obs["backFocusIsCitation"] is True


def test_the_status_text_is_announced_from_outside_the_button(tmp_path):  # C11
    html = page_text(tmp_path)
    button = re.search(r'<button[^>]*id="status"[^>]*>(.*?)</button>', html, re.S).group(1)
    assert "role=" not in button and "aria-live" not in button  # a button's children are presentational
    assert re.search(r'id="statusAnnounce"[^>]*role="status"|role="status"[^>]*id="statusAnnounce"', html)
    obs = run_harness(tmp_path, "status_live")
    assert obs["announced"] == obs["shown"] == "model connected" and obs["inButton"] == 0
