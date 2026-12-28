import { AmazonAsinText } from "../../../../shared/components/AmazonAsinLink";

export function QueueSourceText({ text }: { readonly text: string }): React.JSX.Element {
  const listingId = /^etsy:(\d{6,20})$/i.exec(text)?.[1];
  if (!listingId) return <AmazonAsinText text={text} />;

  return (
    <>
      Etsy{" "}
      <a
        href={"https://www.etsy.com/listing/" + listingId}
        target="_blank"
        rel="noopener noreferrer"
        title={"Mở " + listingId + " trên Etsy trong tab mới"}
        className="font-medium text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
        onKeyDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        {listingId}
      </a>
    </>
  );
}
