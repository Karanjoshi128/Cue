/** What people read while the sign-in service doesn't answer: nobody can say who they are, but they keep their session. */
export const SIGN_IN_UNREACHABLE = "Cue can't check your sign-in right now. You're still signed in, so try again in a minute.";

/** Marks that error for the app's error page, since a production build keeps an error's text from the browser. */
export const SIGN_IN_UNREACHABLE_DIGEST = "SIGN_IN_UNREACHABLE";
