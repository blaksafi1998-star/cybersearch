import { useState as useReactState, useRef as useReactRef, useCallback } from "react";
import { format } from "date-fns";
import { Trash2, AlertTriangle, Shield, Skull, Clock, Search } from "lucide-react";
import { 
  useGetSearchHistory, 
  useDeleteSearchHistory, 
  useClearSearchHistory,
  getGetSearchHistoryQueryKey
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";

export default function History() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  
  const { data: history, isLoading } = useGetSearchHistory();
  const deleteMutation = useDeleteSearchHistory();
  const clearMutation = useClearSearchHistory();

  const handleDelete = (id: number) => {
    deleteMutation.mutate({ id }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getGetSearchHistoryQueryKey() });
        toast({
          title: "Log purged",
          description: "Search trace has been removed from the system.",
        });
      }
    });
  };

  const handleClearAll = () => {
    clearMutation.mutate(undefined, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getGetSearchHistoryQueryKey() });
        toast({
          title: "System wiped",
          description: "All search logs have been permanently deleted.",
          variant: "destructive",
        });
      }
    });
  };

  return (
    <div className="max-w-4xl mx-auto space-y-8 animate-in fade-in zoom-in duration-500">
      <div className="flex items-center justify-between pb-6 border-b border-primary/20">
        <div>
          <h1 className="text-3xl font-black uppercase tracking-widest text-primary/80 glow-text flex items-center gap-3">
            <Clock className="h-8 w-8" />
            Audit Logs
          </h1>
          <p className="text-sm text-muted-foreground mt-2">Historical trace of all scanning operations.</p>
        </div>
        
        {history && history.length > 0 && (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="outline" className="border-destructive text-destructive hover:bg-destructive hover:text-destructive-foreground gap-2 font-bold tracking-widest">
                <AlertTriangle className="h-4 w-4" />
                PURGE ALL LOGS
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent className="glass border-destructive/50">
              <AlertDialogHeader>
                <AlertDialogTitle className="text-destructive font-bold uppercase tracking-widest">Wipe System Logs?</AlertDialogTitle>
                <AlertDialogDescription className="text-muted-foreground font-mono">
                  This action cannot be undone. This will permanently delete your entire search history from the servers.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel className="border-primary/20 hover:bg-primary/10">CANCEL</AlertDialogCancel>
                <AlertDialogAction onClick={handleClearAll} className="bg-destructive text-destructive-foreground hover:bg-destructive/80 font-bold">
                  CONFIRM PURGE
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </div>

      <div className="space-y-4">
        {isLoading ? (
          Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="glass-card p-4 flex justify-between items-center">
              <div className="space-y-2 w-1/2">
                <Skeleton className="h-5 w-full bg-primary/10" />
                <Skeleton className="h-4 w-2/3 bg-primary/10" />
              </div>
              <Skeleton className="h-8 w-24 bg-primary/10 rounded-md" />
            </div>
          ))
        ) : history && history.length > 0 ? (
          <div className="relative border-l border-primary/20 ml-4 pl-6 space-y-6">
            {history.map((item) => (
              <div key={item.id} className="relative group">
                {/* Timeline dot */}
                <div className={`absolute -left-[31px] top-4 h-3 w-3 rounded-full border-2 border-background ring-4 ${item.mode === 'clearnet' ? 'bg-secondary ring-secondary/20' : 'bg-destructive ring-destructive/20'}`} />
                
                <div className="glass-card p-5 flex flex-col md:flex-row gap-4 justify-between items-start md:items-center">
                  <div className="space-y-2 flex-1">
                    <div className="flex items-center gap-3">
                      <span className="font-bold text-lg text-foreground flex items-center gap-2">
                        <Search className="h-4 w-4 text-muted-foreground" />
                        {item.query}
                      </span>
                      <Badge variant="outline" className={`uppercase text-xs font-bold ${
                        item.mode === 'clearnet' 
                        ? 'border-secondary/50 text-secondary bg-secondary/10' 
                        : 'border-destructive/50 text-destructive bg-destructive/10'
                      }`}>
                        {item.mode === 'clearnet' ? <Shield className="h-3 w-3 mr-1" /> : <Skull className="h-3 w-3 mr-1" />}
                        {item.mode}
                      </Badge>
                      <Badge variant="secondary" className="bg-primary/20 text-primary border-primary/30">
                        {item.engine}
                      </Badge>
                    </div>
                    
                    <div className="flex items-center gap-4 text-xs font-mono text-muted-foreground">
                      <span className="flex items-center gap-1">
                        <Clock className="h-3 w-3" />
                        {format(new Date(item.searchedAt), 'MMM dd, yyyy HH:mm:ss')}
                      </span>
                      <span>•</span>
                      <span>{item.resultsCount} results found</span>
                    </div>
                  </div>

                  <Button 
                    variant="ghost" 
                    size="icon"
                    onClick={() => handleDelete(item.id)}
                    className="shrink-0 text-muted-foreground hover:text-destructive hover:bg-destructive/10 opacity-0 group-hover:opacity-100 transition-opacity"
                    title="Delete trace"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="glass-card p-12 text-center space-y-4">
            <Search className="h-12 w-12 text-muted-foreground mx-auto opacity-50" />
            <h3 className="text-xl font-bold text-muted-foreground">NO LOGS FOUND</h3>
            <p className="text-sm text-muted-foreground/80">Search history is completely clean.</p>
          </div>
        )}
      </div>
    </div>
  );
}
