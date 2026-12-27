import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LockKeyhole, LockKeyholeOpen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api, getConfiguredDesktopApiBaseUrl } from "@/lib/api";
import { DropdownMenuItem, DropdownMenuLabel } from "./ui/dropdown-menu";

/** Marks one note as an original text. Shows nothing while offline or when the instance is older than this. */
export const MemoOriginalMenuItem = ({ memoId }: { memoId: string }) => {
  const { t } = useTranslation();
  const client = useQueryClient();
  const queryKey = ["memo-original", getConfiguredDesktopApiBaseUrl(), memoId];
  const query = useQuery({ queryKey, queryFn: () => api.getMemoOriginal(memoId), retry: false, staleTime: 0, refetchOnMount: "always" });
  const change = useMutation({
    mutationFn: (marked: boolean) => api.setMemoOriginal(memoId, marked),
    onSuccess: (state) => { client.setQueryData(queryKey, state); },
  });
  if (!query.data) return null;
  const { marked, original } = query.data;
  const Icon = marked ? LockKeyholeOpen : LockKeyhole;
  return <>
    <DropdownMenuItem
      className="flex min-h-9 w-full items-center gap-2 px-3 text-left text-xs text-slate-700 hover:bg-slate-50 cursor-pointer outline-none"
      disabled={change.isPending || (original && !marked)}
      onSelect={(event) => { event.preventDefault(); change.mutate(!marked); }}
    >
      <Icon className="h-4 w-4 shrink-0 text-slate-500" />
      {t(marked ? "notebookTree.unmarkOriginal" : original ? "notebookTree.originalThroughNotebook" : "notebookTree.markOriginal")}
    </DropdownMenuItem>
    {change.isError && <DropdownMenuLabel role="alert" className="break-words font-normal text-destructive">{t("notebookTree.originalSaveFailed")}</DropdownMenuLabel>}
  </>;
};
