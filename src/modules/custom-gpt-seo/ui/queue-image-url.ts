export function queueImageUrl(url: string): string {
  return url.replace(/^https:\/\/manual\.ffp\.invalid\/([a-zA-Z0-9_-]+)\/([a-f0-9]{32})\//,
    "/api/v1/manual-products/$1/$2/images/");
}
