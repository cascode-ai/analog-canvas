import type { ModelChoice } from "./model-catalog";

export function ModelChoiceSelect({
  label = "Model",
  value,
  choices,
  disabled,
  onChange,
}: {
  label?: string;
  value: string;
  choices: readonly ModelChoice[];
  disabled?: boolean;
  onChange(value: string): void;
}) {
  const groups = Map.groupBy(choices, (choice) => choice.source);
  return (
    <select
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.currentTarget.value)}
    >
      {[...groups].map(([source, models]) => (
        <optgroup key={source} label={source}>
          {models.map(({ label, value }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
