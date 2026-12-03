// Forward context only to the same project's player, which validates returnTo.
const back = document.getElementById('back-to-walkthrough');
if (back) {
  const destination = new URL('../walkthrough/', location.href);
  const requested = new URLSearchParams(location.search).get('returnTo');
  if (requested && requested.length <= 4096) destination.searchParams.set('returnTo', requested);
  back.href = destination.href;
}
