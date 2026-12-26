"use client";

import { Fault, type ErrorPageProps } from "@/components/fault";

export default function Error(props: ErrorPageProps) {
  return <Fault {...props} home={{ href: "/dashboard", label: "Back to dashboard" }} />;
}
