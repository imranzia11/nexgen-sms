// The Dialer workspace is the same page as the dashboard, rendered in Dialer
// mode (it reads the route to decide). Keeping one implementation means
// uploads, leads and the dialer behave identically in both places.
export { default } from "../dashboard/page";
