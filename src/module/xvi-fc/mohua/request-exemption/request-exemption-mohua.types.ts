/** Response shape for both approve and reject - the one `data[]` entry's post-decision state. */
export interface RequestExemptionDecideResponseData {
  requestId: string;
  formId: number;
  currentFormStatus: number;
  currentFormStatusLabel: string;
}

/** A State's exemption request as MoHUA reads it before deciding. */
export interface ExemptionRequestDetails {
  /** The ground the State selected, as its form words it today. */
  ground: string;
  details: string;
  /** `url` is signed and lasts the session, so it must never be cached. */
  document: { name: string; url: string } | null;
}
