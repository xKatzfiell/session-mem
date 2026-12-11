/** On/off control. The name comes from the element labelled by `labelledBy`, so the row title is the accessible name. */
export function Switch({ checked, onChange, labelledBy }: { checked: boolean; onChange: (checked: boolean) => void; labelledBy: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-pill border border-hairline transition-colors duration-fast ease-openbot ${checked ? 'bg-solid' : 'bg-subtle'}`}
    >
      <span
        aria-hidden="true"
        className={`block size-4 rounded-pill bg-canvas transition-transform duration-fast ease-openbot ${checked ? 'translate-x-4' : 'translate-x-0.5'}`}
      />
    </button>
  );
}
