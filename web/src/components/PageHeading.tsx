import type { Page, pageInfo } from '../pages/pageInfo.ts';

// Heading for non-split console pages (currently only logs).
export function PageHeading({ info }: { info: (typeof pageInfo)[Page] }) {
  return (
    <section className="heading">
      <h1>{info.title}</h1>
    </section>
  );
}
