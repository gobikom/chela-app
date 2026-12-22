import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { addConnector, CONNECTOR_NAME, forgetConnectorFiles, TIMEOUT_MAX, type AddOutcome, type PickedFile } from "../bridge/connectors";
import { Button } from "../ui/Button";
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
type Problem = "name" | "url" | "command" | "timeout" | "args";

/** The same rule as chela's: an http(s) address with a host. The desktop checks it again. */
export function validUrl(value: string): boolean {
  if (value === "" || value.length > URL_MAX || value.startsWith("-") || [...value].some((c) => c <= "\u001f" || c === "\u007f" || /\s/.test(c))) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
  } catch {
    return false;
  }
}

/** One program option per non-empty line, each passed as it is. */
export function programArgs(text: string): string[] {
  return text.split("\n").map((line) => line.replace(/\r$/, "")).filter((line) => line !== "");
}

function problems(input: { name: string; transport: Transport; url: string; command: string; args: string[]; timeout: string }): Problem[] {
  const found: Problem[] = [];
  if (!CONNECTOR_NAME.test(input.name)) found.push("name");
  if (input.transport === "web") {
    if (!validUrl(input.url.trim())) found.push("url");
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
 */
export function ConnectorAdd({ onBack, onAdded }: { onBack: () => void; onAdded: () => void }) {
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
  const [more, setMore] = useState(false);
  const [autoload, setAutoload] = useState(true);
  const [timeout, setTimeoutText] = useState("");
  const [shown, setShown] = useState(false);
  const [adding, setAdding] = useState(false);
  const [outcome, setOutcome] = useState<Exclude<AddOutcome, "added"> | null>(null);
  const [confirm, setConfirm] = useState<HTMLElement | null>(null);
  const busy = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    heading.current?.focus();
    alive.current = true;
    return () => { alive.current = false; void forgetConnectorFiles(); };
  }, []);

  const args = programArgs(argText);
  const found = problems({ name, transport, url, command, args, timeout });
  const show = (field: Problem) => shown && found.includes(field);
  const focusFirst = () => {
    const order: Problem[] = ["name", transport === "web" ? "url" : "command", "args", "timeout"];
    const first = order.find((field) => found.includes(field));
    if (first === "timeout") setMore(true);
    // The timeout field mounts after `more` opens, so look it up on the next frame of the same task queue.
    queueMicrotask(() => document.getElementById(`${id}-${first}`)?.focus());
  };

  const submit = async (replace: boolean) => {
    if (busy.current) return;
    setShown(true);
    if (found.length > 0) { focusFirst(); return; }
    busy.current = true;
    setAdding(true);
    setOutcome(null);
    const timeoutSecs = timeout.trim() === "" ? undefined : Number(timeout.trim());
    const result = await addConnector({
      name, transport: transport === "web" ? "web" : "program", replace,
      ...(transport === "web" ? { url: url.trim(), ...(token && { tokenFile: token.id }) } : { command: command.trim(), args, ...(env && { envFile: env.id }) }),
      ...(autoload ? {} : { autoload: false }),
      ...(timeoutSecs !== undefined && { timeoutSecs }),
    });
    busy.current = false;
    if (!alive.current) return;
    setAdding(false);
    if (result === "added") { onAdded(); return; }
    setOutcome(result);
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
      {outcome !== null && outcome !== "exists" && (
        <Notice tone="bad" role="alert" data-connector-error title={t("connectors.add.err_title")}>{t(addErrorKey(outcome))}</Notice>
      )}

      {field("name", t("connectors.add.name"), t("connectors.add.name_hint"), t("connectors.add.name_invalid"), (props) => (
        <Field {...props} ref={nameField} dir="ltr" className="w-full font-mono" value={name} autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={64}
          placeholder="github" aria-required={true} onChange={(event) => { setName(event.target.value); setOutcome(null); }} onBlur={() => { if (name !== "") setShown(true); }} />
      ))}

      <div className="flex flex-col gap-1.5">
        <span id={`${id}-type`} className={LABEL}>{t("connectors.add.type")}</span>
        <Segmented kind="radio" name={`${id}-transport`} aria-labelledby={`${id}-type`} value={transport} onChange={(value) => { setTransport(value); setOutcome(null); }}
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
          <ConnectorFile purpose="env" label={t("connectors.add.env")} optional hint={t("connectors.add.env_hint")} choose={t("connectors.add.env_choose")}
            file={env} onChange={setEnv} disabled={adding} />
        </>
      ) : (
        <>
          {field("url", t("connectors.add.url"), t("connectors.add.url_hint"), t("connectors.add.url_invalid"), (props) => (
            <Field {...props} dir="ltr" inputMode="url" className="w-full font-mono" value={url} autoComplete="off" autoCapitalize="off" spellCheck={false}
              placeholder="https://mcp.example.com/sse" aria-required={true} onChange={(event) => { setUrl(event.target.value); setOutcome(null); }} />
          ))}
          <ConnectorFile purpose="token" label={t("connectors.add.token")} optional hint={t("connectors.add.token_hint")} choose={t("connectors.add.token_choose")}
            file={token} onChange={setToken} disabled={adding} />
        </>
      )}

      <div className="flex flex-col gap-3">
        <div>
          <Button variant="ghost" aria-expanded={more} aria-controls={`${id}-more`} onClick={() => setMore(!more)}>
            <span aria-hidden="true">{more ? "⌄" : "›"}</span> {t("connectors.add.more")}
          </Button>
        </div>
        {more && (
          <div id={`${id}-more`} className="flex flex-col gap-4" data-connector-more>
            <Switch checked={autoload} onChange={setAutoload} label={t("connectors.use_new_tasks")} description={t("connectors.add.use_note")} />
            {field("timeout", t("connectors.add.timeout"), t("connectors.add.timeout_hint"), t("connectors.add.timeout_invalid"), (props) => (
              <Field {...props} dir="ltr" inputMode="numeric" className="w-40" value={timeout} autoComplete="off" placeholder="" onChange={(event) => { setTimeoutText(event.target.value); setOutcome(null); }} />
            ), true)}
          </div>
        )}
      </div>

      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onBack}>{t("connectors.cancel")}</Button>
        <Button type="submit" aria-disabled={adding || undefined} aria-busy={adding || undefined} onClick={(event) => { if (adding) event.preventDefault(); }} data-connector-submit>
          {adding ? t("connectors.add.busy") : t("connectors.add.submit")}
        </Button>
      </div>
      {/* Announces the busy state and the end of it, once. */}
      <p role="status" className="sr-only">{adding ? t("connectors.add.busy") : ""}</p>

      {confirm !== null && (
        <DangerConfirm anchor={confirm} name={name} title="connectors.replace.title" body="connectors.replace.body" yes="connectors.replace.yes"
          onClose={() => setConfirm(null)} onYes={() => { setConfirm(null); void submit(true); }} />
      )}
    </form>
  );
}
