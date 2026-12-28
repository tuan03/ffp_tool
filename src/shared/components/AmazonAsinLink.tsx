interface Props {
  asin: string;
  /** A known Amazon source can also use a numeric ISBN. */
  amazon?: boolean;
  onOpen?: () => void;
}

export function AmazonAsinLink({ asin, amazon, onOpen }: Props): React.JSX.Element {
  const code = asin.trim().toUpperCase();
  if (!(amazon ?? code.startsWith("B")) || !/^[A-Z0-9]{10}$/.test(code)) return <>{asin}</>;
  return (
    <a href={"https://www.amazon.com/dp/" + code} target="_blank" rel="noopener noreferrer"
      title={"Mở " + code + " trên Amazon trong tab mới"}
      className="font-medium text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => { event.stopPropagation(); onOpen?.(); }}>
      {code}
    </a>
  );
}

export function AmazonAsinText({ text }: { text: string }): React.JSX.Element {
  const codes = /\b(?:B(?=[A-Z0-9]*[0-9])[0-9A-Z]{9}|(?<=ASIN )\d{9}[0-9X])\b/g;
  const parts: React.ReactNode[] = [];
  let offset = 0;
  for (const match of text.matchAll(codes)) {
    parts.push(text.slice(offset, match.index), <AmazonAsinLink key={match.index} asin={match[0]} amazon />);
    offset = match.index + match[0].length;
  }
  return <>{parts}{text.slice(offset)}</>;
}
