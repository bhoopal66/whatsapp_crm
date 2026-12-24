/**
 * Sent on `window` when a note was added to a customer from outside the
 * screen that shows their notes (the staff assistant opens over any
 * page). `detail` is the contact id. A screen showing that customer
 * reads its notes again; any other screen reads them when it is opened.
 */
export const CONTACT_NOTE_ADDED_EVENT = 'wacrm:contact-note-added';
