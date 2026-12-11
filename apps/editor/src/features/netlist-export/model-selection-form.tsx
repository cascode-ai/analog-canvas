import { useState } from "react";
import type { ModelChoice } from "./model-catalog";
import { ModelChoiceSelect } from "./model-choice-select";
import type { ModelSelectionDraft } from "./model-selection";

export function ModelSelectionForm({
  choices,
  current,
  draftFor,
  action,
  disabled,
  onApply,
}: {
  choices: readonly ModelChoice[];
  current: string;
  draftFor(
    target: string,
    parameters: Record<string, string>,
  ): ModelSelectionDraft | undefined;
  action: "Apply model" | "Place with model";
  disabled?: boolean;
  onApply(
    target: string,
    parameters: Record<string, string>,
  ): string | undefined;
}) {
  const [draft, setDraft] = useState<{
    target: string;
    parameters: Record<string, string>;
  }>();
  const [error, setError] = useState<string>();
  const target = draft?.target ?? current;
  const proposed = draft || action === "Place with model";
  let details: ModelSelectionDraft | undefined;
  let failed: string | undefined;
  try {
    details = proposed ? draftFor(target, draft?.parameters ?? {}) : undefined;
  } catch (reason) {
    failed = reason instanceof Error ? reason.message : String(reason);
  }

  return (
    <form
      className="device-model-form"
      onSubmit={(event) => {
        event.preventDefault();
        try {
          const message =
            details?.problem ?? onApply(target, draft?.parameters ?? {});
          setError(message);
          if (!message) setDraft(undefined);
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      }}
    >
      <fieldset disabled={disabled}>
        <label>
          Model
          <ModelChoiceSelect
            value={target}
            choices={choices}
            onChange={(value) => {
              setDraft({ target: value, parameters: {} });
              setError(undefined);
            }}
          />
        </label>
        {details ? (
          <>
            {details.fields.map((field) => (
              <label key={field.name}>
                {field.label}
                <input
                  aria-label={`Model ${field.label}`}
                  required={field.required}
                  value={draft?.parameters[field.name] ?? field.value}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setDraft({
                      target,
                      parameters: { ...draft?.parameters, [field.name]: value },
                    });
                  }}
                />
                <small>{field.hint}</small>
              </label>
            ))}
            {details.message ? <p>{details.message}</p> : null}
            <button type="submit">{action}</button>
          </>
        ) : null}
        {draft && action === "Apply model" ? (
          <button
            type="button"
            onClick={() => {
              setDraft(undefined);
              setError(undefined);
            }}
          >
            Cancel model change
          </button>
        ) : null}
        {error || failed ? <p role="alert">{error ?? failed}</p> : null}
      </fieldset>
    </form>
  );
}
