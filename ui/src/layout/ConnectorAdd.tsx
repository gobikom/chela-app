import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { addConnector, beginConnectorSession, CONNECTOR_NAME, forgetConnectorFiles, releaseConnectorFile, TIMEOUT_MAX, type AddOutcome, type PickedFile } from "../bridge/connectors";
import { Button } from "../ui/Button";
import { Disclosure } from "../ui/Disclosure";
import { Field, FieldArea } from "../ui/Field";
import { Notice } from "../ui/Notice";
import { Segmented } from "../ui/Segmented";
import { Switch } from "../ui/Switch";
import { ConnectorFile } from "./ConnectorFile";
import { DangerConfirm } from "./ConnectorConfirm";
import { addErrorKey, NAME_SLOT, withName } from "./connector-text";

const LABEL = "text-13 font-semibold text-fg";
const HINT = "text-13 text-muted";
const ERROR = "text-13 text-warn";
const URL_MAX = 2048;
const COMMAND_MAX = 1024;
const ARG_MAX = 1024;
const ARGS_MAX = 32;

type Transport = "program" | "web";
type Problem = "name" | "url" | "command" | "timeout" | "args" | "token";

/**
 * Why an address is not accepted: `invalid` (not an http(s) address with a host) or `secret` (it carries a username, password,
 * token or `?query`/`#fragment`: a secret never goes in the address, only in a token file). The desktop checks it again.
 */
export function urlIssue(value: string): "invalid" | "secret" | null {
  if (value === "" || value.length > URL_MAX || value.startsWith("-") || [...value].some((c) => c <= "\u001f" || c === "\u007f" || /\s/.test(c))) return "invalid";
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "") return "invalid";
    return url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || value.includes("?") || value.includes("#") || value.includes("@") ? "secret" : null;
  } catch {
    return "invalid";
  }
}

export const validUrl = (value: string): boolean => urlIssue(value) === null;

/** One program option per non-empty line, each passed as it is. */
export function programArgs(text: string): string[] {
  return text.split("\n").map((line) => line.replace(/\r$/, "")).filter((line) => line !== "");
}

function problems(input: { name: string; transport: Transport; url: string; command: string; args: string[]; timeout: string; token: boolean }): Problem[] {
  const found: Problem[] = [];
  if (!CONNECTOR_NAME.test(input.name)) found.push("name");
  if (input.transport === "web") {
    const address = input.url.trim();
    if (urlIssue(address) !== null) found.push("url");
    // A token is only ever sent over https.
    else if (input.token && !address.toLowerCase().startsWith("https://")) found.push("token");
  } else {
    const command = input.command.trim();
    if (command === "" || command.length > COMMAND_MAX || command.startsWith("-") || command.includes("\0")) found.push("command");
    if (input.args.length > ARGS_MAX || input.args.some((arg) => arg.length > ARG_MAX || arg.includes("\0"))) found.push("args");
  }
  const timeout = input.timeout.trim();
  if (timeout !== "" && !(/^\d{1,6}$/.test(timeout) && Number(timeout) >= 1 && Number(timeout) <= TIMEOUT_MAX)) found.push("timeout");
  return found;
}

/**
 * The Add connector page (layout L-A: a page inside Customize > Connectors, with Back). The page passes the details to chela
 * through the desktop; chela saves them. Nothing here opens, reads, stores or logs a token or settings file.
 *
 * Secrets contract: a web address may not carry a username, password or query (a token goes in a token file, https only). A
 * program's options are a user-typed contract passed to chela once: they are not stored, echoed, logged or listed back, and the
 * field says not to put passwords or keys there (use an env file, `--env-file`). Running a program is approved natively.
 */
export function ConnectorAdd({ onBack, onAdded, onUnconfirmed }: { onBack: () => void; onAdded: () => void; onUnconfirmed: () => void }) {
  const { t } = useTranslation();
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<Transport>("program");
  const [url, setUrl] = useState("");
  const [command, setCommand] = useState("");
  const [argText, setArgText] = useState("");
  const [token, setToken] = useState<PickedFile | null>(null);
  const [env, setEnv] = useState<PickedFile | null>(null);
  const [session, setSession] = useState<number | null>(null);
  const [more, setMore] = useState(false);
  const [autoload, setAutoload] = useState(true);
  const [timeout, setTimeoutText] = useState("");
  const [shown, setShown] = useState(false);
  const [adding, setAdding] = useState(false);
  const [outcome, setOutcome] = useState<Exclude<AddOutcome, "added"> | null>(null);
  const [confirm, setConfirm] = useState<HTMLElement | null>(null);
  const busy = useRef(false);
  const alive = useRef(true);
  const submitButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    heading.current?.focus();
    alive.current = true;
    // One session per visit: the picked files belong to it, and leaving the page forgets them.
    void beginConnectorSession().then((id) => { if (alive.current) setSession(id); });
    return () => { alive.current = false; void forgetConnectorFiles(); };
  }, []);

  // The other kind of connector does not use these: let the desktop forget them.
  const dropFiles = () => {
    for (const picked of [token, env]) if (picked) void releaseConnectorFile(picked.id);
    setToken(null);
    setEnv(null);
  };

  const args = programArgs(argText);
  const found = problems({ name, transport, url, command, args, timeout, token: transport === "web" && token !== null });
  const urlSecret = transport === "web" && urlIssue(url.trim()) === "secret";
  const show = (field: Problem) => shown && found.includes(field);
  const focusFirst = () => {
    const order: Problem[] = ["name", transport === "web" ? "url" : "command", "token", "args", "timeout"];
    const first = order.find((field) => found.includes(field));
    if (first === "timeout") setMore(true);
    // The timeout field mounts after `more` opens, so look it up on the next frame of the same task queue.
    queueMicrotask(() => document.getElementById(`${id}-${first}`)?.focus());
  };

  const submit = async (replace: boolean) => {
    if (busy.current || session === null) return;
    setShown(true);
    if (found.length > 0) { focusFirst(); return; }
    busy.current = true;
    setAdding(true);
    setOutcome(null);
    const timeoutSecs = timeout.trim() === "" ? undefined : Number(timeout.trim());
    const result = await addConnector({
      session, name, transport: transport === "web" ? "web" : "program", replace,
      ...(transport === "web" ? { url: url.trim(), ...(token && { tokenFile: token.id }) } : { command: command.trim(), args, ...(env && { envFile: env.id }) }),
      ...(autoload ? {} : { autoload: false }),
      ...(timeoutSecs !== undefined && { timeoutSecs }),
    });
    busy.current = false;
    if (!alive.current) return;
    setAdding(false);
    if (result === "added") { onAdded(); return; }
    setOutcome(result);
    // The save may have happened: refresh the list underneath so a retry is not made blind.
    if (result === "unconfirmed") onUnconfirmed();
  };

  const field = (key: Problem, label: string, hint: string, invalid: string, control: (props: Record<string, unknown>) => ReactNode, optional = false) => {
    const bad = show(key);
    return (
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-${key}`} className={LABEL}>{label}{optional && <span className="font-normal text-muted"> {t("connectors.optional")}</span>}</label>
        {control({ id: `${id}-${key}`, "aria-invalid": bad ? true : undefined, "aria-describedby": bad ? `${id}-${key}-error` : `${id}-${key}-hint` })}
        {bad ? <p id={`${id}-${key}-error`} role="alert" className={ERROR}>{invalid}</p> : <span id={`${id}-${key}-hint`} className={HINT}>{hint}</span>}
      </div>
    );
  };

  return (
    <form noValidate onSubmit={(event) => { event.preventDefault(); void submit(false); }} className="flex flex-col gap-4" data-connector-add>
      <div><Button variant="ghost" aria-label={t("connectors.back_label")} onClick={onBack}><span aria-hidden="true">‹</span> {t("connectors.back")}</Button></div>
      <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold text-fg outline-none">{t("connectors.add.title")}</h2>
      <p className="text-13 text-muted">{t("connectors.add.intro")}</p>

      {outcome === "exists" && (
        <Notice tone="warn" role="alert" data-connector-exists
          title={withName(t("connectors.add.exists", { name: NAME_SLOT }), name)}
          action={<Button variant="danger" onClick={(event) => setConfirm(event.currentTarget)}>{t("connectors.add.replace")}</Button>}>
          {t("connectors.add.exists_note")}
        </Notice>
      )}
      {(outcome === "denied" || outcome === "unconfirmed") && (
        <Notice tone="warn" role="alert" data-connector-error>{t(addErrorKey(outcome))}</Notice>
      )}
      {outcome !== null && outcome !== "exists" && outcome !== "denied" && outcome !== "unconfirmed" && (
        <Notice tone="bad" role="alert" data-connector-error title={t("connectors.add.err_title")}>{t(addErrorKey(outcome))}</Notice>
      )}

      {field("name", t("connectors.add.name"), t("connectors.add.name_hint"), t("connectors.add.name_invalid"), (props) => (
        <Field {...props} ref={nameField} dir="ltr" className="w-full font-mono" value={name} autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={64}
          placeholder="github" aria-required={true} onChange={(event) => { setName(event.target.value); setOutcome(null); }} onBlur={() => { if (name !== "") setShown(true); }} />
      ))}

      <div className="flex flex-col gap-1.5">
        <span id={`${id}-type`} className={LABEL}>{t("connectors.add.type")}</span>
        <Segmented kind="radio" name={`${id}-transport`} aria-labelledby={`${id}-type`} value={transport} onChange={(value) => { setTransport(value); setOutcome(null); dropFiles(); }}
          options={[{ value: "program", label: t("connectors.add.type_local") }, { value: "web", label: t("connectors.add.type_web") }]} />
      </div>

      {transport === "program" ? (
        <>
          {field("command", t("connectors.add.program"), t("connectors.add.program_hint"), t("connectors.add.program_invalid"), (props) => (
            <Field {...props} dir="ltr" className="w-full font-mono" value={command} autoComplete="off" autoCapitalize="off" spellCheck={false} placeholder="npx" aria-required={true}
              onChange={(event) => { setCommand(event.target.value); setOutcome(null); }} />
          ))}
          {field("args", t("connectors.add.args"), t("connectors.add.args_hint"), t("connectors.add.err_invalid"), (props) => (
            <FieldArea {...props} dir="ltr" rows={3} className="w-full font-mono" value={argText} autoComplete="off" autoCapitalize="off" spellCheck={false}
              onChange={(event) => { setArgText(event.target.value); setOutcome(null); }} />
          ), true)}
          <p className={HINT} data-connector-args-secret>{t("connectors.add.args_secret")}</p>
          <ConnectorFile purpose="env" session={session} label={t("connectors.add.env")} optional hint={t("connectors.add.env_hint")} choose={t("connectors.add.env_choose")}
            file={env} onChange={setEnv} disabled={adding} />
        </>
      ) : (
        <>
          {field("url", t("connectors.add.url"), t("connectors.add.url_hint"), t(urlSecret ? "connectors.add.url_secret" : "connectors.add.url_invalid"), (props) => (
            <Field {...props} dir="ltr" inputMode="url" className="w-full font-mono" value={url} autoComplete="off" autoCapitalize="off" spellCheck={false}
              placeholder="https://mcp.example.com/sse" aria-required={true} onChange={(event) => { setUrl(event.target.value); setOutcome(null); }} />
          ))}
          <ConnectorFile purpose="token" session={session} controlId={`${id}-token`} error={show("token") ? t("connectors.add.token_https") : undefined} label={t("connectors.add.token")} optional hint={t("connectors.add.token_hint")} choose={t("connectors.add.token_choose")}
            file={token} onChange={setToken} disabled={adding} />
        </>
      )}

      <Disclosure label={t("connectors.add.more")} open={more} onToggle={() => setMore(!more)}>
        <div className="flex flex-col gap-4" data-connector-more>
            <Switch checked={autoload} onChange={setAutoload} label={t("connectors.use_new_tasks")} description={t("connectors.add.use_note")} />
            {field("timeout", t("connectors.add.timeout"), t("connectors.add.timeout_hint"), t("connectors.add.timeout_invalid"), (props) => (
              <Field {...props} dir="ltr" inputMode="numeric" className="w-40" value={timeout} autoComplete="off" placeholder="" onChange={(event) => { setTimeoutText(event.target.value); setOutcome(null); }} />
            ), true)}
          </div>
      </Disclosure>

      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onBack}>{t("connectors.cancel")}</Button>
        <Button ref={submitButton} type="submit" aria-disabled={adding || session === null || undefined} aria-busy={adding || undefined} onClick={(event) => { if (adding) event.preventDefault(); }} data-connector-submit>
          {adding ? t("connectors.add.busy") : t("connectors.add.submit")}
        </Button>
      </div>
      {/* Announces the busy state and the end of it, once. */}
      <p role="status" className="sr-only">{adding ? t("connectors.add.busy") : ""}</p>

      {confirm !== null && (
        <DangerConfirm anchor={confirm} name={name} title="connectors.replace.title" body="connectors.replace.body" yes="connectors.replace.yes"
          onClose={() => setConfirm(null)} onYes={() => { setConfirm(null); submitButton.current?.focus(); void submit(true); }} />
      )}
    </form>
  );
}
