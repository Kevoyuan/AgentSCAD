"use client";

import { useEffect, useRef, useState } from "react";
import { Paperclip, FileBox, Loader2, Download } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useI18n } from "@/components/i18n-provider";
import type { Job } from "../types";

function visionDefault(model: string) {
  if (!model) return "provider:env-deepseek:deepseek-flash";
  return model.replace(/:deepseek-v4-(flash|pro)$/, ":deepseek-flash");
}

type Props = {
  model: string;
  prompt: string;
  onJob: (job: Job) => Promise<void>;
};

export function CadImport({ model, prompt, onJob }: Props) {
  const { t } = useI18n();
  const [local, setLocal] = useState(false);
  useEffect(() => {
    setLocal(["localhost", "127.0.0.1", "[::1]"].includes(location.hostname));
  }, []);
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [vision, setVision] = useState(true);
  const [repair, setRepair] = useState(true);
  const [engine, setEngine] = useState("");
  const chooser = useRef<HTMLInputElement>(null);
  const editing = /\.ste?p$/i.test(file?.name || "");
  const choose = (item?: File) => {
    if (!item) return;
    setFile(item);
    setError(item.size > 32 * 1024 * 1024 ? t("32 MB maximum") : "");
  };
  async function submit() {
    if (!file || busy) return;
    setBusy(true);
    setError("");
    try {
      const body = new FormData();
      body.append("file", file);
      body.append("text", text);
      body.append("model", engine);
      body.append("vision", String(vision));
      body.append("repair", String(repair));
      const response = await fetch("/api/jobs/import", {
        method: "POST",
        body,
      });
      const data = await response.json();
      if (!response.ok) throw new Error(t(data.error));
      setFile(undefined);
      setOpen(false);
      await onJob(data.job);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Import failed"));
    } finally {
      setBusy(false);
    }
  }
  if (!local) return null;
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (busy) return;
        if (value) {
          setText(prompt.slice(0, 4000));
          setEngine(visionDefault(model));
          setError("");
        }
        setOpen(value);
      }}
    >
      <DialogTrigger asChild>
        <button
          type="button"
          className="linear-focus-ring grid size-7 shrink-0 place-items-center rounded text-[var(--shell-text-muted)] hover:bg-[var(--shell-hover)] max-[959px]:size-11"
          title={t("Import drawing or STEP")}
          aria-label={t("Import drawing or STEP")}
        >
          <Paperclip size={15} />
        </button>
      </DialogTrigger>
      <DialogContent
        showCloseButton={!busy}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-md"
      >
        <DialogTitle>{t("Import drawing or STEP")}</DialogTitle>
        <DialogDescription>
          {t(
            "Generate a part from a drawing or edit a STEP solid in a new job.",
          )}
        </DialogDescription>
        <input
          hidden
          ref={chooser}
          type="file"
          accept=".png,.jpg,.jpeg,.webp,.step,.stp"
          onChange={(event) => {
            choose(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => chooser.current?.click()}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            if (!busy) choose(e.dataTransfer.files[0]);
          }}
          className="linear-focus-ring flex min-w-0 flex-col items-center gap-2 rounded-lg border border-dashed p-5 text-sm hover:bg-muted"
        >
          <FileBox size={24} />
          <span className="max-w-full truncate">
            {file?.name || t("Drop a file here or browse")}
          </span>
          <span className="text-xs text-muted-foreground">
            PNG · JPEG · WebP · STEP · STP · 32 MB
          </span>
        </button>
        <label className="grid gap-2 text-sm">
          {editing ? t("STEP edit instruction") : t("Drawing hint (optional)")}
          <textarea
            disabled={busy}
            className="rounded-md border bg-transparent p-2 text-sm"
            rows={3}
            value={text}
            placeholder={
              editing
                ? "Shrink the diameter of the largest bore by 2mm."
                : t("Include units or clarify a view")
            }
            maxLength={4000}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            disabled={busy}
            checked={editing ? vision : repair}
            onChange={(e) =>
              editing
                ? setVision(e.target.checked)
                : setRepair(e.target.checked)
            }
          />
          {editing
            ? t("Use vision if feature matching fails")
            : t("Try one repair if checks fail")}
        </label>
        {(!editing || vision) && (
          <label className="grid gap-1 text-xs text-muted-foreground">
            {t("Vision model")}
            <select
              value={engine}
              disabled={busy}
              onChange={(e) => setEngine(e.target.value)}
              className="rounded border bg-background p-2"
            >
              {[
                ...new Set(
                  [
                    visionDefault(model),
                    model,
                    "provider:env-deepseek:deepseek-flash",
                  ].filter(Boolean),
                ),
              ].map((id) => (
                <option key={id} value={id}>
                  {id.replace(/^provider:/, "")}
                </option>
              ))}
            </select>
            {editing
              ? t(
                  "Vision sends part views and feature dimensions to the model.",
                )
              : t(
                  "The drawing is sent to the selected model for generation and checks.",
                )}
          </label>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <button
          type="button"
          disabled={
            busy ||
            !file ||
            file.size > 32 * 1024 * 1024 ||
            (editing && !text.trim())
          }
          onClick={() => void submit()}
          className="flex items-center justify-center gap-2 rounded-md bg-primary p-2 text-sm text-primary-foreground disabled:opacity-50"
        >
          {busy ? (
            <>
              <Loader2 size={16} className="animate-spin" />
              {t("Building and checking geometry…")}
            </>
          ) : editing ? (
            t("Edit STEP")
          ) : (
            t("Build from drawing")
          )}
        </button>
      </DialogContent>
    </Dialog>
  );
}

export function ImportFiles({ job }: { job: Job }) {
  const { t } = useI18n();
  const url = "/api/jobs/import?job=" + encodeURIComponent(job.id);
  const [details, setDetails] = useState<string[]>([]);
  async function inspect() {
    try {
      const response = await fetch(url + "&file=report");
      if (!response.ok) throw new Error();
      const report = await response.json();
      const d = report.diagnostics;
      setDetails([
        ...(d.extents
          ? [
              d.extents.join(" × ") + " mm",
              ...d.holes.map(
                (hole: { diameter: number }) => "Ø" + hole.diameter + " mm",
              ),
            ]
          : []),
        ...(d.measured != null
          ? [
              t("Measured") +
                " " +
                Number(d.measured.toFixed(4)) +
                (d.operation === "remove" ? "" : " mm"),
            ]
          : []),
        ...(d.errors || []),
        ...(report.spec?.uncertainties || []),
        ...(report.constraints?.uncertain || []),
        ...(d.visualSelection?.conflicts || []),
        ...(d.visualSelection?.response.result.conflicts || []),
      ]);
    } catch {
      setDetails([t("Import unavailable")]);
    }
  }
  return (
    <div className="mb-1 flex flex-wrap items-center gap-3 rounded-md bg-[var(--shell-module-solid)] px-3 py-2 text-xs">
      <span className="mr-auto">
        {job.state === "HUMAN_REVIEW"
          ? t("Review required")
          : t("Imported version")}
      </span>
      <button
        type="button"
        className="linear-focus-ring hover:underline"
        aria-expanded={details.length > 0}
        onClick={() => (details.length ? setDetails([]) : void inspect())}
      >
        {t("Measurements")}
      </button>
      <a
        className="inline-flex items-center gap-1 hover:underline"
        href={url}
        download
      >
        <Download size={13} /> STEP
      </a>
      <a className="hover:underline" href={url + "&file=report"} download>
        {t("Import report")}
      </a>
      {details.length > 0 && (
        <ul className="max-h-32 w-full overflow-y-auto border-t pt-2 select-text">
          {details.map((line, i) => (
            <li className="py-0.5" key={i}>
              {line}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
