const paths = {
  bag: 'M3 8h18l-1 12H4L3 8ZM8 9V6a4 4 0 0 1 8 0v3M9 14q3 4 6 0',
  book: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  box: 'M3 7l9-5 9 5v10l-9 5-9-5V7l9 5 9-5M12 12v10M7 5l9 5',
  swap: 'M3 7h17l-4-4M21 17H4l4 4M20 7l-4 4M4 17l4-4',
  pin: 'M12 22S4 14 4 10a8 8 0 1 1 16 0c0 4-8 12-8 12M15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  menu: 'M3 6h18M3 12h18M3 18h18',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l4 2',
  down: 'm6 9 6 6 6-6',
  thumb: 'M17 4h4v10h-4M17 5l-3-2H6q-2 0-2 2l-2 8q0 2 2 2h6l-1 5q0 2 3 1l5-8Z',
  check: 'm5 12 4 4 10-10',
  close: 'M6 6l12 12M6 18 18 6',
  shield: 'M12 2l8 3v6q0 7-8 11-8-4-8-11V5l8-3Zm-4 9 3 3 5-5',
  back: 'M9 5 3 11l6 6M3 11h12a6 6 0 0 1 6 6v2',
  send: 'M12 20V4M5 11l7-7 7 7',
  layers: 'm12 3 10 5-10 5L2 8ZM2 12l10 5 10-5M2 16l10 5 10-5',
  doc: 'M5 3h10l5 5v13H5ZM14 3v6h6M9 13h7M9 17h5',
  pulse: 'M2 12h5l3-8 4 16 3-8h5',
  copy: 'M8 8h12v13H8zM16 5V3H3v13h2'
};

export function ChatIcon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
