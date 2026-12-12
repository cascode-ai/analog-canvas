export function NetlistProfileCode({
  text,
  error,
  onChange,
}: {
  text: string;
  error: string | null;
  onChange(text: string): void;
}) {
  return (
    <section
      className="netlist-profile-code"
      aria-label="Netlist configuration"
    >
      <h2>Netlist configuration</h2>
      <p>
        Edit or paste the JSON to choose the process, model presets for all
        following devices, and output format. Edit a model’s starting values in
        its family’s parameters.
      </p>
      <textarea
        aria-label="Netlist configuration JSON"
        value={text}
        onChange={(event) => onChange(event.currentTarget.value)}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        wrap="off"
        aria-invalid={!!error}
      />
      {error ? (
        <p role="alert">
          {error} Copying is paused until the configuration is valid.
        </p>
      ) : (
        <p>
          The Project stores process and model presets. Model library files
          belong in the Simulation source configuration.
        </p>
      )}
    </section>
  );
}
