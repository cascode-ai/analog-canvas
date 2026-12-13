import { useState } from "react";
import type { ModelChoice } from "./model-catalog";
import { ModelChoiceSelect } from "./model-choice-select";
import type { ModelSelectionDraft } from "./model-selection";

export function ModelSelectionForm({
  choices,
  current,
  draftFor,
  onApply,
}: {
  choices: readonly ModelChoice[];
  current: string;
  draftFor(
    target: string,
    parameters: Record<string, string>,
  ): ModelSelectionDraft | undefined;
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
  let details: ModelSelectionDraft | undefined;
  let failed: string | undefined;
  try {
    details = draftFor(target, draft?.parameters ?? {});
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
      <fieldset>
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
            <button type="submit">Place with model</button>
          </>
        ) : null}
        {error || failed ? <p role="alert">{error ?? failed}</p> : null}
      </fieldset>
    </form>
  );
}
