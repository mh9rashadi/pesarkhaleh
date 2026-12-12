"""Guarded, read-only Parda DB access for Pesar Khaleh guests granted the `parda` scope.

The bridge (not the guest model) runs this. SQL comes on stdin.
  python parda-guest-q.py sql            -> TSV, max 100 rows (for the model to read)
  python parda-guest-q.py csv <out.csv>  -> CSV file, max 5000 rows (sent to the guest)
  python parda-guest-q.py schema [table] -> table list with row counts, or one table's columns
Connects to the REPLICA tunnel (localhost:15432) in a read-only transaction with a statement timeout.
Exit 2 = refused by the guard, 3 = DB unreachable, 1 = query error.
"""
import sys, re, csv, json, pathlib

try:
    import psycopg
except ImportError:
    print("psycopg not installed"); sys.exit(1)

MAX_ROWS_TEXT, MAX_ROWS_CSV, MAX_CELL, MAX_OUT = 100, 5000, 300, 7000

# Things a superuser could do from inside a SELECT that go beyond reading Parda data.
BLOCK = re.compile(r"""\b(
    insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|copy|call|do|vacuum|analyze|
    reindex|cluster|lock|listen|notify|prepare|execute|deallocate|discard|reset|set|refresh|
    set_config|dblink\w*|lo_\w+|pg_read_\w+|pg_ls_\w+|pg_stat_file|pg_file_\w+|pg_terminate_backend|
    pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|pg_promote|pg_sleep\w*|pg_authid|pg_shadow|
    pg_user_mapping\w*|pg_hba_file_rules|pg_ident_file_mappings|pg_settings|pg_logical\w*|
    pg_replication\w*|pg_create\w*|pg_drop\w*|pg_switch_wal|txid_current|query_to_xml\w*|
    current_setting|pg_import_system_collations|pg_backup\w*
)\b""", re.I | re.X)


# --- SELLER DATA ONLY (owner, 2026-12-12): guests must never query buyer data. Enforced on Postgres's own
# EXPLAIN (VERBOSE) plan, so it also catches SELECT *, views, CTEs, subqueries and whole-row refs like to_jsonb(o).
BUYER_TABLES = {
    "buyer_journeys", "daily_buyers", "checkout_sessions", "checkout_basket_lines", "aap_accounts", "credit_approvals",
    "bnpl_quotes", "care_contacts", "care_contact_aliases", "care_prospects", "care_newcomer_queue", "cart_nudge_claims",
    "connect_in_replies", "ig_dm_archive", "ig_dm_thread_refusals", "ig_p2_comment_ctx", "ig_story_asks",
    "ig_story_bindings", "inbound_comment_events", "rescue_sms", "sso_return_hints", "assist_events_out",
    "assist_threads", "ig_outbound_attempts", "inbound_deliveries", "native_signin_limits", "viewed_prices",
    "pg_auth_mon", "postgres_log",
}
BUYER_TABLE_RE = re.compile(r"^(postgres_log_\d+|failed_authentication_\d+)$")
BUYER_COLS = {
    "recipient_name", "recipient_mobile", "recipient_address", "recipient_postal", "recipient_id",
    "buyer_basalam_id", "buyer_mobile", "buyer_token_enc", "buyer_display_name", "buyer_id",
    "saved_addresses_enc", "saved_addresses_until", "address_id", "address_typed", "address_arm",
    "address_after_pay", "address_given_at", "address_source", "shipping_option_city",
    "commenter_id", "sender_id", "sender_ref", "first_sender_ref", "agree_senders", "author_id", "author_username",
    "comment_text", "raw_body", "conversation_ref", "session_ref", "ua_family", "provider_request", "request_json",
    "payload", "body", "person_id", "tracking_ref",
}
BUYER_COL_RE = re.compile(r"\b(" + "|".join(sorted(BUYER_COLS)) + r")\b")
WHOLE_ROW_RE = re.compile(r"\b\w+\.\*")
SELLER_JOURNEY_RE = re.compile(r"journey\)?\s*=\s*'(seller|admin)'")
BUYER_MSG = "دیتای خریدارها در دسترس نیست؛ فقط دیتای فروشنده‌ها و آمار فروش"


def buyer_free(cur, sql):
    """None if the plan touches no buyer table/column, else a refusal message."""
    try:
        cur.execute("EXPLAIN (VERBOSE, FORMAT JSON) " + sql)
    except Exception as e:
        return "خطای کوئری: " + str(e).strip()[:600]
    plan = cur.fetchone()[0]
    if isinstance(plan, str):
        plan = json.loads(plan)
    cur.execute("select table_name, count(*) from information_schema.columns where table_schema='public' group by 1")
    ncols = dict(cur.fetchall())
    # A scan may emit the table's full "physical tlist" even when the query uses few columns. That is harmless
    # when the parent node projects (joins, aggregates, Hash feeding a join): what is really used shows up in the
    # parent's own Output/conditions, which are checked. Under pass-through parents (Limit, Sort, Subquery Scan,
    # CTE, top level …) the full list IS the result and is checked.
    PROJECTING = {"Hash Join", "Nested Loop", "Merge Join", "Aggregate", "Group", "Hash"}

    def physical_tlist(node):
        out = node.get("Output") or []
        rel = node.get("Relation Name")
        if rel:
            return len(out) == ncols.get(rel, -1)
        # Hash / Materialize carrying a child's physical tlist
        ch = (node.get("Plans") or [None])[0]
        return bool(ch) and physical_tlist(ch) and len(out) == len(ch.get("Output") or [])

    def walk(node, parent_type=None):
        rel = node.get("Relation Name")
        if rel and (rel in BUYER_TABLES or BUYER_TABLE_RE.match(rel)):
            return f"{BUYER_MSG} (جدول {rel})"
        if rel == "journey_events":
            conds = " ".join(str(node.get(k, "")) for k in ("Filter", "Index Cond", "Recheck Cond"))
            if not SELLER_JOURNEY_RE.search(conds) or re.search(r"\bOR\b|\bNOT\b", conds):
                return f"{BUYER_MSG} (از journey_events فقط با شرط journey = 'seller' یا 'admin')"
        skip_output = parent_type in PROJECTING and physical_tlist(node)
        for k, v in node.items():
            if k in ("Plans", "Alias", "Relation Name", "Schema", "Node Type", "Parent Relationship"):
                continue
            if k == "Output" and skip_output:
                continue
            s = json.dumps(v, ensure_ascii=False)
            m = BUYER_COL_RE.search(s)
            if m:
                return f"{BUYER_MSG} (ستون {m.group(1)})"
            if WHOLE_ROW_RE.search(s):
                return "کل ردیف (x.*) مجاز نیست؛ ستون‌ها را نام ببر"
        for ch in node.get("Plans", []) or []:
            # InitPlan/SubPlan roots are results of their own (scalar subqueries, CTEs): never skip their Output.
            pt = None if ch.get("Parent Relationship") in ("InitPlan", "SubPlan") else node.get("Node Type")
            r = walk(ch, pt)
            if r:
                return r
        return None

    for p in plan:
        r = walk(p.get("Plan", {}))
        if r:
            return r
    return None


def strip_comments(sql):
    sql = re.sub(r"/\*.*?\*/", " ", sql, flags=re.S)
    return re.sub(r"--[^\n]*", " ", sql)


def guard(sql):
    s = strip_comments(sql).strip().rstrip(";").strip()
    if not s:
        return None, "کوئری خالی است"
    if ";" in s:
        return None, "فقط یک کوئری در هر ACTION مجاز است"
    if not re.match(r"^(select|with)\b", s, re.I):
        return None, "فقط SELECT یا WITH ... SELECT مجاز است"
    # Ignore words inside string literals when checking.
    bare = re.sub(r"'(?:[^']|'')*'", "''", s)
    m = BLOCK.search(bare)
    if m:
        return None, f"«{m.group(0)}» مجاز نیست؛ فقط خواندن داده‌ی پردا"
    return s, None


def connect():
    pw = (pathlib.Path.home() / ".kube" / "parda-db.pass").read_text().strip()
    return psycopg.connect(host="127.0.0.1", port=15432, user="postgres", password=pw,
                           dbname="postgres", connect_timeout=8,
                           options="-c default_transaction_read_only=on -c statement_timeout=25000")


def cell(v):
    t = "" if v is None else str(v)
    t = t.replace("\t", " ").replace("\n", " ")
    return t if len(t) <= MAX_CELL else t[:MAX_CELL] + "…"


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "sql"
    try:
        conn = connect()
    except Exception as e:
        print("دیتابیس پردا الان در دسترس نیست (تونل/شبکه): " + str(e).splitlines()[0][:150])
        sys.exit(3)
    with conn, conn.cursor() as cur:
        cur.execute("select pg_is_in_recovery()")
        if not cur.fetchone()[0]:
            print("اتصال به رِپلیکا نیست؛ اجرا نشد"); sys.exit(2)
        if mode == "schema":
            t = sys.argv[2] if len(sys.argv) > 2 else ""
            if t:
                if not re.fullmatch(r"[a-z_][a-z0-9_]{0,62}", t):
                    print("اسم جدول نامعتبر"); sys.exit(2)
                cur.execute("""select column_name, data_type from information_schema.columns
                               where table_schema='public' and table_name=%s order by ordinal_position""", (t,))
                if t in BUYER_TABLES or BUYER_TABLE_RE.match(t):
                    print(BUYER_MSG); return
                rows = [(c, d) for c, d in cur.fetchall() if c not in BUYER_COLS]
                print("\n".join(f"{c}\t{d}" for c, d in rows) or "چنین جدولی نیست")
            else:
                cur.execute("""select relname, n_live_tup from pg_stat_user_tables
                               where schemaname='public' order by relname""")
                print("\n".join(f"{r}\t~{n}" for r, n in cur.fetchall()
                                if r not in BUYER_TABLES and not BUYER_TABLE_RE.match(r)))
            return
        sql, err = guard(sys.stdin.read())
        if err:
            print("رد شد: " + err); sys.exit(2)
        bad = buyer_free(cur, sql)
        if bad:
            if bad.startswith("خطای"):
                print(bad); sys.exit(1)
            print("رد شد: " + bad); sys.exit(2)
        try:
            cur.execute(sql)
        except Exception as e:
            print("خطای کوئری: " + str(e).strip()[:600]); sys.exit(1)
        if cur.description is None:
            print("(بدون خروجی)"); return
        cols = [d.name for d in cur.description]
        if mode == "csv":
            out = pathlib.Path(sys.argv[2])
            rows = cur.fetchmany(MAX_ROWS_CSV + 1)
            more = len(rows) > MAX_ROWS_CSV
            with out.open("w", newline="", encoding="utf-8-sig") as f:
                w = csv.writer(f)
                w.writerow(cols)
                w.writerows([["" if v is None else v for v in r] for r in rows[:MAX_ROWS_CSV]])
            print(f"CSV با {min(len(rows), MAX_ROWS_CSV)} ردیف و {len(cols)} ستون ساخته شد"
                  + (f" (بیش از {MAX_ROWS_CSV} ردیف بود؛ فقط {MAX_ROWS_CSV} تای اول)" if more else ""))
            return
        rows = cur.fetchmany(MAX_ROWS_TEXT + 1)
        lines = ["\t".join(cols)] + ["\t".join(cell(v) for v in r) for r in rows[:MAX_ROWS_TEXT]]
        txt = "\n".join(lines)
        if len(txt) > MAX_OUT:
            txt = txt[:MAX_OUT] + "\n…(بریده شد)"
        print(txt)
        print(f"[{min(len(rows), MAX_ROWS_TEXT)} ردیف" + (f"؛ بیشتر از {MAX_ROWS_TEXT} ردیف بود، فقط {MAX_ROWS_TEXT} تای اول. برای همه از parda.csv استفاده کن" if len(rows) > MAX_ROWS_TEXT else "") + "]")


if __name__ == "__main__":
    main()
