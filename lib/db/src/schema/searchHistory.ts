import { pgTable, text, serial, integer, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const searchHistoryTable = pgTable("search_history", {
  id: serial("id").primaryKey(),
  query: text("query").notNull(),
  engine: text("engine").notNull(),
  mode: text("mode").notNull().default("clearnet"),
  resultsCount: integer("results_count").notNull().default(0),
  searchedAt: timestamp("searched_at").defaultNow().notNull(),
});

export const insertSearchHistorySchema = createInsertSchema(searchHistoryTable).omit({ id: true, searchedAt: true });
export type InsertSearchHistory = z.infer<typeof insertSearchHistorySchema>;
export type SearchHistory = typeof searchHistoryTable.$inferSelect;
