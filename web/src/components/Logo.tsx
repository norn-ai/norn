import nornMark from '../norn-mark.svg';

// Render the shared norn mark asset so the console, /connect, and both page favicons stay in sync.
export function Logo({ tiny = false }: { tiny?: boolean }) {
  return (
    <span className={tiny ? 'logo tiny' : 'logo'}>
      <img src={nornMark} alt="" />
    </span>
  );
}

export function Brand() {
  return (
    <a className="brand" href="/">
      <Logo />
      <span className="brand-name">norn</span>
    </a>
  );
}
