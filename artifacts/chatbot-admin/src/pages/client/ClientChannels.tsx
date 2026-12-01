import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Link } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import {
  MessageCircle, Send, Loader2, Check,
  Copy, Layers, Code, Mic, BookOpen,
} from "lucide-react";
import {
  useGetClientCompany,
  useUpdateClientCompany,
  getGetClientCompanyQueryKey,
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";

import { ChannelIcon } from "@/components/ChannelIcon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Switch } from "@/components/ui/switch";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { Badge } from "@/components/ui/badge";
import { useLanguage } from "@/hooks/use-language";

const formSchema = z.object({
  telegramBotApiKey:         z.string().optional().or(z.literal("")),
  whatsappApiToken:          z.string().optional().or(z.literal("")),
  whatsappPhoneNumberId:     z.string().optional().or(z.literal("")),
  whatsappBusinessAccountId: z.string().optional().or(z.literal("")),
  whatsappNumber:            z.string().optional().or(z.literal("")),
  messengerApiKey:           z.string().optional().or(z.literal("")),
  messengerPageId:           z.string().optional().or(z.literal("")),
  websiteChatbotKey:         z.string().optional().or(z.literal("")),
  fabEnabled:                z.boolean().optional(),
  fabPositionX:              z.number().min(0).max(100).optional(),
  fabPositionY:              z.number().min(0).max(100).optional(),
  voiceReplyEnabled:         z.boolean().optional(),
  voiceReplyVoice:           z.string().optional(),
});

type FormValues = z.infer<typeof formSchema>;
const DEFAULT_FAB_POSITION = { x: 96, y: 92 };
const FAB_POSITION_LIMITS = { minX: 4, maxX: 96, minY: 6, maxY: 94 };
const FAB_PREVIEW_EDGE_PX = 25;
const FAB_PREVIEW_BUTTON_SIZE_PX = 56;

type ChannelStatus = "connected" | "not-configured" | "not-connected";

function getChannelStatus(enabled: boolean, configured: boolean): ChannelStatus {
  if (enabled && configured) return "connected";
  if (enabled && !configured) return "not-configured";
  if (!enabled && configured) return "not-connected";
  return "not-configured";
}

/* â”€â”€ small status badge â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */
function ChannelBadge({ enabled, configured }: { enabled: boolean; configured: boolean }) {
  const { lang } = useLanguage();
  const status = getChannelStatus(enabled, configured);

  if (status === "connected") {
    return (
    <Badge className="ml-auto mr-2 gap-1 bg-emerald-500/15 text-emerald-600 border-emerald-500/30 hover:bg-emerald-500/20 text-[10px] py-0.5">
      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 inline-block" /> {lang === "ar" ? "Ù…ØªØµÙ„" : "Connected"}
    </Badge>
    );
  }

  if (status === "not-connected") {
    return (
      <Badge variant="outline" className="ml-auto mr-2 gap-1 text-amber-600 border-amber-500/30 text-[10px] py-0.5">
        <span className="w-1.5 h-1.5 rounded-full bg-amber-500 inline-block" /> {lang === "ar" ? "ØºÙŠØ± Ù…ØªØµÙ„" : "Not connected"}
      </Badge>
    );
  }

  return (
    <Badge variant="outline" className="ml-auto mr-2 text-[10px] py-0.5 text-muted-foreground">
      {lang === "ar" ? "ØºÙŠØ± Ù…ÙÙ‡ÙŠØ£" : "Not configured"}
    </Badge>
  );
}

export default function ClientChannels() {
  const { t, lang } = useLanguage();
  const { data: company, isLoading } = useGetClientCompany();
  const updateCompany = useUpdateClientCompany();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const initialized = useRef(false);

  /* â”€â”€ master switches (persisted with the company settings) â”€â”€â”€ */
  const [telegramOn,  setTelegramOn]  = useState(false);
  const [whatsappOn,  setWhatsappOn]  = useState(false);
  const [messengerOn, setMessengerOn] = useState(false);
  const [widgetOn,    setWidgetOn]    = useState(false);
  const [voiceReplyOn, setVoiceReplyOn] = useState(false);
  const fabPreviewRef = useRef<HTMLDivElement>(null);
  const [draggingFab, setDraggingFab] = useState(false);
  const [fabPreviewSize, setFabPreviewSize] = useState({ width: 0, height: 0 });


  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      telegramBotApiKey:         "",
      whatsappApiToken:          "",
      whatsappPhoneNumberId:     "",
      whatsappBusinessAccountId: "",
      whatsappNumber:            "",
      messengerApiKey:           "",
      messengerPageId:           "",
      websiteChatbotKey:         "",
      fabEnabled:                false,
      fabPositionX:              DEFAULT_FAB_POSITION.x,
      fabPositionY:              DEFAULT_FAB_POSITION.y,
      voiceReplyEnabled:         false,
      voiceReplyVoice:           "alloy",
    },
  });

  useEffect(() => {
    if (company && !initialized.current) {
      form.reset({
        telegramBotApiKey:         company.telegramBotApiKey         ?? "",
        whatsappApiToken:          company.whatsappApiToken          ?? "",
        whatsappPhoneNumberId:     company.whatsappPhoneNumberId     ?? "",
        whatsappBusinessAccountId: company.whatsappBusinessAccountId ?? "",
        whatsappNumber:            company.whatsappNumber            ?? "",
        messengerApiKey:           company.messengerApiKey           ?? "",
        messengerPageId:           company.messengerPageId           ?? "",
        websiteChatbotKey:         company.websiteChatbotKey         ?? "",
        fabEnabled:                company.fabEnabled                ?? false,
        fabPositionX:              company.fabPositionX              ?? DEFAULT_FAB_POSITION.x,
        fabPositionY:              company.fabPositionY              ?? DEFAULT_FAB_POSITION.y,
        voiceReplyEnabled:         (company as any).voiceReplyEnabled         ?? false,
        voiceReplyVoice:           (company as any).voiceReplyVoice           ?? "alloy",
      });
      /*
       * The switch state is independent from whether credentials exist.
       * A saved false must stay false after leaving and reopening this page.
       * Null is treated as disabled for older records that predate these flags.
       */
      setTelegramOn(company.telegramEnabled ?? false);
      setWhatsappOn(company.whatsappEnabled ?? false);
      setMessengerOn(company.messengerEnabled ?? false);
      setWidgetOn(company.widgetEnabled ?? false);
      setVoiceReplyOn((company as any).voiceReplyEnabled ?? false);
      initialized.current = true;
    }
  }, [company, form]);

  /* Channels are always accessible for the client to configure and toggle on/off */
  const isTelegramAllowed  = true;
  const isWhatsappAllowed  = true;
  const isMessengerAllowed = true;
  const isWidgetAllowed    = true;
  const hasAnyAllowedChannel = true;

  const defaultAccordionValues = [
    isTelegramAllowed && "telegram",
    isWhatsappAllowed && "whatsapp",
    isMessengerAllowed && "messenger",
    isWidgetAllowed && "widget",
  ].filter(Boolean) as string[];

  const isSaving = updateCompany.isPending;

  const onSubmit = (values: FormValues) => {
    const data: Record<string, any> = {
      name: company?.name ?? "",
    };
    if (isTelegramAllowed) {
      data.telegramBotApiKey = values.telegramBotApiKey || null;
      data.telegramEnabled = telegramOn;
    } else {
      data.telegramEnabled = false;
    }
    if (isWhatsappAllowed) {
      data.whatsappApiToken = values.whatsappApiToken || null;
      data.whatsappPhoneNumberId = values.whatsappPhoneNumberId || null;
      data.whatsappBusinessAccountId = values.whatsappBusinessAccountId || null;
      data.whatsappNumber = values.whatsappNumber || null;
      data.whatsappEnabled = whatsappOn;
    } else {
      data.whatsappEnabled = false;
    }
    if (isMessengerAllowed) {
      data.messengerApiKey = values.messengerApiKey || null;
      data.messengerPageId = values.messengerPageId || null;
      data.messengerEnabled = messengerOn;
    } else {
      data.messengerEnabled = false;
    }
    if (isWidgetAllowed) {
      data.websiteChatbotKey = values.websiteChatbotKey || null;
      data.widgetEnabled = widgetOn;
      data.fabEnabled = values.fabEnabled ?? false;
      data.fabPositionX = values.fabPositionX ?? DEFAULT_FAB_POSITION.x;
      data.fabPositionY = values.fabPositionY ?? DEFAULT_FAB_POSITION.y;
      data.voiceReplyEnabled = voiceReplyOn;
      data.voiceReplyVoice = values.voiceReplyVoice || "alloy";
    }

    updateCompany.mutate({ data: data as any }, {
      onSuccess: () => {
        setTelegramOn(telegramOn);
        setWhatsappOn(whatsappOn);
        setMessengerOn(messengerOn);
        setWidgetOn(widgetOn);
        setVoiceReplyOn(voiceReplyOn);
        queryClient.invalidateQueries({ queryKey: getGetClientCompanyQueryKey() });
        toast({ title: lang === "ar" ? "ØªÙ… Ø­ÙØ¸ Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª Ø§Ù„Ù‚Ù†ÙˆØ§Øª Ø¨Ù†Ø¬Ø§Ø­" : "Channels saved successfully" });
      },
      onError: (error: any) => {
        toast({ title: lang === "ar" ? "ÙØ´Ù„ Ø§Ù„Ø­ÙØ¸" : "Failed to save", description: error.message, variant: "destructive" });
      },
    });
  };

  const fabEnabled = form.watch("fabEnabled");
  const fabPositionX = form.watch("fabPositionX") ?? DEFAULT_FAB_POSITION.x;
  const fabPositionY = form.watch("fabPositionY") ?? DEFAULT_FAB_POSITION.y;
  const telegramConfigured = !!form.watch("telegramBotApiKey");
  const whatsappConfigured = !!form.watch("whatsappApiToken");
  const messengerConfigured = !!form.watch("messengerApiKey");
  const widgetConfigured = !!form.watch("websiteChatbotKey");

  useEffect(() => {
    if (!fabEnabled) return;
    const preview = fabPreviewRef.current;
    if (!preview) return;

    const updateSize = () => {
      setFabPreviewSize({ width: preview.clientWidth, height: preview.clientHeight });
    };
    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(preview);
    return () => observer.disconnect();
  }, [fabEnabled]);

  const previewEdgeX = Math.min(52, fabPreviewSize.width / 2);
  const previewEdgeY = Math.min(52, fabPreviewSize.height / 2);
  const isLargeFabPreview = fabPreviewSize.width >= 768;
  const fabIsLeft = fabPositionX < 50;
  const previewLeft = isLargeFabPreview
    ? fabIsLeft
      ? FAB_PREVIEW_EDGE_PX + FAB_PREVIEW_BUTTON_SIZE_PX / 2
      : fabPreviewSize.width - FAB_PREVIEW_EDGE_PX - FAB_PREVIEW_BUTTON_SIZE_PX / 2
    : fabPreviewSize.width
    ? previewEdgeX + Math.max(0, fabPreviewSize.width - previewEdgeX * 2) * (fabPositionX / 100)
    : `clamp(52px, ${fabPositionX}%, calc(100% - 52px))`;
  const previewTop = fabPreviewSize.height
    ? previewEdgeY + Math.max(0, fabPreviewSize.height - previewEdgeY * 2) * (fabPositionY / 100)
    : `clamp(52px, ${fabPositionY}%, calc(100% - 52px))`;

  const updateFabPosition = (clientX: number, clientY: number) => {
    const preview = fabPreviewRef.current;
    if (!preview) return;
    const bounds = preview.getBoundingClientRect();
    const y = Math.round(((clientY - bounds.top) / bounds.height) * 100);
    if (!isLargeFabPreview) {
      const x = Math.round(((clientX - bounds.left) / bounds.width) * 100);
      form.setValue("fabPositionX", Math.min(FAB_POSITION_LIMITS.maxX, Math.max(FAB_POSITION_LIMITS.minX, x)), {
        shouldDirty: true,
      });
    }
    form.setValue("fabPositionY", Math.min(FAB_POSITION_LIMITS.maxY, Math.max(FAB_POSITION_LIMITS.minY, y)), {
      shouldDirty: true,
    });
  };

  const moveFabByKeyboard = (event: KeyboardEvent<HTMLButtonElement>) => {
    const step = event.shiftKey ? 5 : 1;
    let nextX = fabPositionX;
    let nextY = fabPositionY;
    if (!isLargeFabPreview && event.key === "ArrowLeft") nextX -= step;
    if (!isLargeFabPreview && event.key === "ArrowRight") nextX += step;
    if (event.key === "ArrowUp") nextY -= step;
    if (event.key === "ArrowDown") nextY += step;
    if (nextX !== fabPositionX || nextY !== fabPositionY) {
      event.preventDefault();
      form.setValue("fabPositionX", Math.min(FAB_POSITION_LIMITS.maxX, Math.max(FAB_POSITION_LIMITS.minX, nextX)), { shouldDirty: true });
      form.setValue("fabPositionY", Math.min(FAB_POSITION_LIMITS.maxY, Math.max(FAB_POSITION_LIMITS.minY, nextY)), { shouldDirty: true });
    }
  };


  if (isLoading) {
    return (
      <div className="space-y-6 max-w-4xl mx-auto">
        <Skeleton className="h-10 w-48" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-4xl mx-auto pb-12">

      {/* â”€â”€ Bot Manager Hero Operations Banner â”€â”€ */}
      <div
        className="relative overflow-hidden rounded-3xl p-4 sm:p-6 md:p-8 text-white shadow-xl shadow-blue-600/15 border border-white/10"
        style={{
          background: "linear-gradient(135deg, #1e40af 0%, #2563eb 50%, #1d4ed8 100%)",
        }}
      >
        <div className="absolute -right-10 -bottom-10 w-64 h-64 bg-white/10 rounded-full blur-2xl pointer-events-none" />
        <div className="absolute right-40 -top-10 w-48 h-48 bg-blue-300/20 rounded-full blur-xl pointer-events-none" />

        <div className="relative z-10 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-5">
          <div className="flex items-start gap-3.5 sm:gap-5">
            <div className="w-12 h-12 sm:w-16 sm:h-16 rounded-2xl bg-white/15 backdrop-blur-md border border-white/25 shadow-[inset_0_0_0_2px_rgba(255,255,255,0.18)] flex items-center justify-center shrink-0 mt-0.5">
              <i className="fa-solid fa-satellite-dish text-xl sm:text-3xl text-white"></i>
            </div>
            <div className="min-w-0 flex-1">
              <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-white/15 backdrop-blur-md text-[11px] font-semibold text-blue-100 mb-1.5 border border-white/20">
                Multi-Channel Deployment
              </div>
              <h1 className="text-xl sm:text-2xl md:text-3xl font-extrabold tracking-tight text-white leading-tight">
                {t("channels_title")}
              </h1>
              <p className="text-xs sm:text-sm text-blue-100/90 mt-1.5 max-w-xl leading-relaxed">
                {t("channels_desc")}
              </p>
            </div>
          </div>

          <Link href="/client/channels-guide" className="shrink-0 self-start sm:self-auto">
            <Button
              type="button"
              variant="outline"
              className="bg-white/10 hover:bg-white/20 text-white border-white/25 shadow-sm backdrop-blur-md rounded-xl font-bold flex items-center gap-2 cursor-pointer transition-all hover:scale-[1.02]"
            >
              <BookOpen className="w-4 h-4 text-sky-300" />
              <span>{lang === "ar" ? "Ø¯Ù„ÙŠÙ„ Ø§Ù„Ø±Ø¨Ø· Ø¨Ø§Ù„ØªÙØµÙŠÙ„" : "Integration Guide"}</span>
            </Button>
          </Link>
        </div>
      </div>

      {/* â”€â”€ Form â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */}
      <Form {...form}>
        <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">

          {/* â”€â”€ Quick Link to Guide â”€â”€ */}
          <div className="relative overflow-hidden rounded-2xl border border-blue-200/80 dark:border-blue-900/60 bg-gradient-to-r from-blue-50/90 via-indigo-50/50 to-white dark:from-blue-950/40 dark:via-indigo-950/25 dark:to-slate-900/40 p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm">
            <div className="flex items-start sm:items-center gap-3.5">
              <div className="w-10 h-10 rounded-xl bg-blue-600/10 dark:bg-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0 border border-blue-500/20">
                <BookOpen className="w-5 h-5" />
              </div>
              <div className="space-y-0.5">
                <h4 className="font-bold text-sm text-foreground">
                  {lang === "ar" ? "Ù‡Ù„ ØªØ­ØªØ§Ø¬ Ù…Ø³Ø§Ø¹Ø¯Ø© ÙÙŠ Ø±Ø¨Ø· ÙˆØ§ØªØ³Ø§Ø¨ Ø£Ùˆ Ù…Ø§Ø³Ù†Ø¬Ø±ØŸ" : "Need help connecting WhatsApp or Messenger?"}
                </h4>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {lang === "ar"
                    ? "Ø§Ø³ØªØ¹Ù† Ø¨Ø§Ù„Ø¯Ù„ÙŠÙ„ Ø§Ù„ØªÙØ§Ø¹Ù„ÙŠ Ø§Ù„Ø´Ø§Ù…Ù„ Ù„Ø®Ø·ÙˆØ§Øª Ø¥Ù†Ø´Ø§Ø¡ ØªØ·Ø¨ÙŠÙ‚ Meta ÙˆØªÙØ¹ÙŠÙ„ Ø§Ù„Ù€ Webhook ÙˆØ±Ø¨Ø· Ø§Ù„Ø¨ÙˆØª Ø®Ø·ÙˆØ© Ø¨Ø®Ø·ÙˆØ©."
                    : "Use our comprehensive step-by-step interactive guide with live Webhook URLs and tokens."}
                </p>
              </div>
            </div>
            <Link href="/client/channels-guide" className="shrink-0 self-end sm:self-auto">
              <Button
                type="button"
                size="sm"
                className="bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold gap-2 shadow-sm cursor-pointer"
              >
                <BookOpen className="w-4 h-4" />
                <span>{lang === "ar" ? "ÙØªØ­ Ø¯Ù„ÙŠÙ„ Ø§Ù„Ø±Ø¨Ø·" : "Open Guide"}</span>
              </Button>
            </Link>
          </div>

          {!hasAnyAllowedChannel && (
            <div className="rounded-2xl border border-dashed border-amber-500/30 bg-amber-500/5 p-8 text-center space-y-4 shadow-sm">
              <div className="w-14 h-14 rounded-2xl bg-amber-500/15 text-amber-600 flex items-center justify-center mx-auto border border-amber-500/25">
                <MessageCircle className="w-7 h-7" />
              </div>
              <div className="space-y-1.5">
                <h3 className="font-bold text-base">
                  {lang === "ar" ? "Ù‚Ù†ÙˆØ§Øª Ø§Ù„ØªÙˆØ§ØµÙ„ Ù…Ø¹Ø·Ù„Ø© Ø­Ø§Ù„ÙŠØ§Ù‹" : "Communication Channels Disabled"}
                </h3>
                <p className="text-xs text-muted-foreground max-w-md mx-auto leading-relaxed">
                  {lang === "ar"
                    ? "ØªÙ… ØªØ¹Ø·ÙŠÙ„ Ù‚Ù†ÙˆØ§Øª Ø§Ù„ØªÙˆØ§ØµÙ„ Ù„Ø­Ø³Ø§Ø¨Ùƒ Ù…Ù† Ù‚Ø¨Ù„ Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ù†Ø¸Ø§Ù…. Ø¹Ù†Ø¯ Ù‚ÙŠØ§Ù… Ø§Ù„Ù…Ø³Ø¤ÙˆÙ„ Ø¨ØªÙØ¹ÙŠÙ„ Ø£ÙŠ Ù‚Ù†Ø§Ø© (ÙˆØ§ØªØ³Ø§Ø¨ØŒ ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…ØŒ Ù…Ø§Ø³Ù†Ø¬Ø±ØŒ Ø§Ù„ÙˆÙŠØ¯Ø¬Øª)ØŒ Ø³ØªØ¸Ù‡Ø± Ù‡Ù†Ø§ Ù…Ø¨Ø§Ø´Ø±Ø© Ù„Ø¥Ø¹Ø¯Ø§Ø¯Ù‡Ø§ ÙˆØªÙØ¹ÙŠÙ„Ù‡Ø§."
                    : "Communication channels are currently disabled for your account by the administrator. Once enabled by the admin, channels will automatically appear here."}
                </p>
              </div>
            </div>
          )}

          <Accordion type="multiple" defaultValue={defaultAccordionValues} className="space-y-3">

            {/* â•â• TELEGRAM â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â• */}
            {isTelegramAllowed && (
            <AccordionItem value="telegram" className="bg-card border border-[#DCE7FF] dark:border-slate-800 rounded-2xl px-1 overflow-hidden shadow-sm">
              <AccordionTrigger className="hover:no-underline px-2 sm:px-4 py-4 [&>svg]:ml-0">
                <div className="flex items-center gap-2 sm:gap-3 flex-1 min-w-0 flex-wrap sm:flex-nowrap">
                  <ChannelIcon channel="telegram" size={22} />
                  <span className="font-semibold">{lang === "ar" ? "Ø¨ÙˆØª ØªÙ„ÙŠØ¬Ø±Ø§Ù…" : "Telegram"}</span>
                  <ChannelBadge enabled={telegramOn} configured={telegramConfigured} />
                  {/* master switch â€” stopPropagation so accordion doesn't toggle */}
                  <div
                    className="shrink-0"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    <Switch
                      checked={telegramOn}
                      onCheckedChange={setTelegramOn}
                      aria-label="Enable Telegram channel"
                    />
                  </div>
                </div>
              </AccordionTrigger>

              <AccordionContent className="px-4 pb-5 space-y-4">
                {!telegramOn ? (
                  <p className="text-sm text-muted-foreground py-2">
                    {lang === "ar" ? "Ù‚Ù… Ø¨ØªÙØ¹ÙŠÙ„ Ø§Ù„Ù…ÙØªØ§Ø­ Ø¨Ø§Ù„Ø£Ø¹Ù„Ù‰ Ù„ØªÙ‡ÙŠØ¦Ø© Ø¨ÙˆØª ØªÙ„ÙŠØ¬Ø±Ø§Ù…." : "Toggle the switch above to configure your Telegram bot."}
                  </p>
                ) : (
                  <div className="space-y-4 animate-in fade-in slide-in-from-top-2 duration-200">
                    <FormField
                      control={form.control}
                      name="telegramBotApiKey"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>{t("channels_telegram_token")}</FormLabel>
                          <FormControl>
                            <PasswordInput
                              {...field}
                              className="bg-background"
                              placeholder="110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"
                            />
                          </FormControl>
                          <FormDescription className="text-[11px]">
                            {lang === "ar" ? (
                              <>Ø£Ù†Ø´Ø¦ Ø¨ÙˆØªØ§Ù‹ Ø¹Ø¨Ø± <a href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer" className="text-primary underline hover:no-underline">@BotFather</a> ÙÙŠ ØªÙ„ÙŠØ¬Ø±Ø§Ù… ÙˆØ§Ù„ØµÙ‚ Ø§Ù„Ø±Ù…Ø² Ù‡Ù†Ø§.</>
                            ) : (
                              <>Create a bot via <a href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer" className="text-primary underline hover:no-underline">@BotFather</a> on Telegram and paste the token here.</>
                            )}
                          </FormDescription>
                          <FormMessage />
                        </FormItem>
                      )}
                    />

                  </div>
                )}
              </AccordionContent>
            </AccordionItem>
            )}

            {/* â•â• WHATSAPP â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â• */}
            {isWhatsappAllowed && (
            <AccordionItem value="whatsapp" className="bg-card border border-[#DCE7FF] dark:border-slate-800 rounded-2xl px-1 overflow-hidden shadow-sm">
              <AccordionTrigger className="hover:no-underline px-2 sm:px-4 py-4 [&>svg]:ml-0">
                <div className="flex items-center gap-2 sm:gap-3 flex-1 min-w-0 flex-wrap sm:flex-nowrap">
                  <ChannelIcon channel="whatsapp" size={22} />
                  <span className="font-semibold">{lang === "ar" ? "ÙˆØ§ØªØ³Ø§Ø¨ Ù„Ù„Ø£Ø¹Ù…Ø§Ù„" : "WhatsApp"}</span>
                  <ChannelBadge enabled={whatsappOn} configured={whatsappConfigured} />
                  <div
                    className="shrink-0"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    <Switch
                      checked={whatsappOn}
                      onCheckedChange={setWhatsappOn}
                      aria-label="Enable WhatsApp channel"
                    />
                  </div>
                </div>
              </AccordionTrigger>

              <AccordionContent className="px-4 pb-5 space-y-4">
                {!whatsappOn ? (
                  <p className="text-sm text-muted-foreground py-2">
                    {lang === "ar" ? "Ù‚Ù… Ø¨ØªÙØ¹ÙŠÙ„ Ø§Ù„Ù…ÙØªØ§Ø­ Ø¨Ø§Ù„Ø£Ø¹Ù„Ù‰ Ù„ØªÙ‡ÙŠØ¦Ø© Ø­Ø³Ø§Ø¨ ÙˆØ§ØªØ³Ø§Ø¨ Ù„Ù„Ø£Ø¹Ù…Ø§Ù„." : "Toggle the switch above to configure your WhatsApp Business account."}
                  </p>
                ) : (
                  <div className="space-y-4 animate-in fade-in slide-in-from-top-2 duration-200">
                    <FormField
                      control={form.control}
                      name="whatsappApiToken"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>{t("channels_whatsapp_token")}</FormLabel>
                          <FormControl>
                            <PasswordInput {...field} className="bg-background" placeholder="â€¢â€¢â€¢â€¢â€¢â€¢â€¢â€¢" />
                          </FormControl>
                          <FormDescription className="text-[11px]">
                            {lang === "ar" ? "Ø±Ù…Ø² Ø§Ù„ÙˆØµÙˆÙ„ Ø§Ù„Ø¯Ø§Ø¦Ù… Ù…Ù† Meta Business â† WhatsApp â† Ø¥Ø¹Ø¯Ø§Ø¯ API." : "Permanent access token from Meta Business â†’ WhatsApp â†’ API Setup."}
                          </FormDescription>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <div className="grid sm:grid-cols-2 gap-4">
                      <FormField
                        control={form.control}
                        name="whatsappPhoneNumberId"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>{t("channels_whatsapp_phone_id")}</FormLabel>
                            <FormControl>
                              <Input {...field} className="bg-background" placeholder="123456789012345" />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={form.control}
                        name="whatsappBusinessAccountId"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>{t("channels_whatsapp_account_id")}</FormLabel>
                            <FormControl>
                              <Input {...field} className="bg-background" placeholder="987654321098765" />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </div>
                    <FormField
                      control={form.control}
                      name="whatsappNumber"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>{t("channels_whatsapp_display_number")}</FormLabel>
                          <FormControl>
                            <Input {...field} className="bg-background" placeholder="15551234567" />
                          </FormControl>
                          <FormDescription className="text-[11px]">
                            {lang === "ar" ? "Ø§Ù„ØµÙŠØºØ© Ø§Ù„Ø¯ÙˆÙ„ÙŠØ© Ù„Ù„Ø£Ø±Ù‚Ø§Ù… Ø¨Ø¯ÙˆÙ† Ø±Ù…ÙˆØ² (Ù…Ø«Ø§Ù„: 966501234567). ØªØ³ØªØ®Ø¯Ù… Ù„Ø¥Ù†Ø´Ø§Ø¡ Ø±Ø§Ø¨Ø· wa.me." : "International format, digits only (e.g. 15551234567). Used to build your wa.me share link."}
                          </FormDescription>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                )}
              </AccordionContent>
            </AccordionItem>
            )}

            {/* â•â• MESSENGER â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â• */}
            {isMessengerAllowed && (
            <AccordionItem value="messenger" className="bg-card border border-[#DCE7FF] dark:border-slate-800 rounded-2xl px-1 overflow-hidden shadow-sm">
              <AccordionTrigger className="hover:no-underline px-2 sm:px-4 py-4 [&>svg]:ml-0">
                <div className="flex items-center gap-2 sm:gap-3 flex-1 min-w-0 flex-wrap sm:flex-nowrap">
                  <ChannelIcon channel="messenger" size={22} />
                  <span className="font-semibold">{lang === "ar" ? "ÙÙŠØ³Ø¨ÙˆÙƒ Ù…Ø§Ø³Ù†Ø¬Ø±" : "Messenger"}</span>
                  <ChannelBadge enabled={messengerOn} configured={messengerConfigured} />
                  <div
                    className="shrink-0"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    <Switch
                      checked={messengerOn}
                      onCheckedChange={setMessengerOn}
                      aria-label="Enable Messenger channel"
                    />
                  </div>
                </div>
              </AccordionTrigger>

              <AccordionContent className="px-4 pb-5 space-y-4">
                {!messengerOn ? (
                  <p className="text-sm text-muted-foreground py-2">
                    {lang === "ar" ? "Ù‚Ù… Ø¨ØªÙØ¹ÙŠÙ„ Ø§Ù„Ù…ÙØªØ§Ø­ Ø¨Ø§Ù„Ø£Ø¹Ù„Ù‰ Ù„ØªÙ‡ÙŠØ¦Ø© ØµÙØ­Ø© ÙÙŠØ³Ø¨ÙˆÙƒ Ù…Ø§Ø³Ù†Ø¬Ø±." : "Toggle the switch above to configure your Facebook Messenger page."}
                  </p>
                ) : (
                  <div className="space-y-4 animate-in fade-in slide-in-from-top-2 duration-200">
                    <FormField
                      control={form.control}
                      name="messengerApiKey"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>{t("channels_messenger_token")}</FormLabel>
                          <FormControl>
                            <PasswordInput {...field} className="bg-background" placeholder="â€¢â€¢â€¢â€¢â€¢â€¢â€¢â€¢" />
                          </FormControl>
                          <FormDescription className="text-[11px]">
                            {lang === "ar" ? "ÙŠØªÙ… Ø¥Ù†Ø´Ø§Ø¤Ù‡ Ù…Ù† Meta for Developers â† ØªØ·Ø¨ÙŠÙ‚Ùƒ â† Messenger â† Ø§Ù„Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª â† Ø±Ù…ÙˆØ² Ø§Ù„ÙˆØµÙˆÙ„." : "Generated in Meta for Developers â†’ your App â†’ Messenger â†’ Settings â†’ Access Tokens."}
                          </FormDescription>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="messengerPageId"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>{t("channels_messenger_page_id")}</FormLabel>
                          <FormControl>
                            <Input
                              {...field}
                              className="bg-background"
                              placeholder={lang === "ar" ? "ÙŠØªÙ… Ø¬Ù„Ø¨Ù‡ ØªÙ„Ù‚Ø§Ø¦ÙŠØ§Ù‹ Ø¹Ù†Ø¯ Ø­ÙØ¸ Ø§Ù„Ø±Ù…Ø²" : "Auto-fetched when token is saved"}
                            />
                          </FormControl>
                          <FormDescription className="text-[11px]">
                            {lang === "ar" ? "ÙŠØªÙ… Ù…Ù„Ø¤Ù‡ ØªÙ„Ù‚Ø§Ø¦ÙŠØ§Ù‹ Ù…Ù† Meta Ø¨Ù…Ø¬Ø±Ø¯ Ø­ÙØ¸ Ø±Ù…Ø² Ø§Ù„ÙˆØµÙˆÙ„." : "Populated automatically from Meta when the Page Access Token is saved."}
                          </FormDescription>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                )}
              </AccordionContent>
            </AccordionItem>
            )}

            {/* â•â• WEBSITE WIDGET â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â• */}
            {isWidgetAllowed && (
            <AccordionItem value="widget" className="bg-card border border-[#DCE7FF] dark:border-slate-800 rounded-2xl px-1 overflow-hidden shadow-sm">
              <AccordionTrigger className="hover:no-underline px-2 sm:px-4 py-4 [&>svg]:ml-0">
                <div className="flex items-center gap-2 sm:gap-3 flex-1 min-w-0 flex-wrap sm:flex-nowrap">
                  <ChannelIcon channel="widget" size={22} />
                  <span className="font-semibold">{t("channels_website_title")}</span>
                  <ChannelBadge enabled={widgetOn} configured={widgetConfigured} />
                  <div
                    className="shrink-0"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    <Switch
                      checked={widgetOn}
                      onCheckedChange={(checked) => {
                        setWidgetOn(checked);
                        if (checked && !form.getValues("websiteChatbotKey")) {
                          form.setValue("websiteChatbotKey", crypto.randomUUID());
                        }
                      }}
                      aria-label="Enable Website Widget channel"
                    />
                  </div>
                </div>
              </AccordionTrigger>

              <AccordionContent className="px-4 pb-5 space-y-4">
                {!widgetOn ? (
                  <p className="text-sm text-muted-foreground py-2">
                    {lang === "ar" ? "Ù‚Ù… Ø¨ØªÙØ¹ÙŠÙ„ Ø§Ù„Ù…ÙØªØ§Ø­ Ø¨Ø§Ù„Ø£Ø¹Ù„Ù‰ Ù„ØªÙ‡ÙŠØ¦Ø© ÙˆÙŠØ¯Ø¬Øª Ù…Ø­Ø§Ø¯Ø«Ø© Ø§Ù„Ù…ÙˆÙ‚Ø¹." : "Toggle the switch above to configure your website chat widget."}
                  </p>
                ) : (
                  <div className="space-y-4 animate-in fade-in slide-in-from-top-2 duration-200">
                    <FormField
                      control={form.control}
                      name="websiteChatbotKey"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>{t("channels_website_key")}</FormLabel>
                          <FormControl>
                            <Input
                              type="text"
                              readOnly
                              value={
                                field.value
                                  ? field.value.length > 8
                                    ? `${field.value.slice(0, 4)}${"â€¢".repeat(Math.max(8, field.value.length - 8))}${field.value.slice(-4)}`
                                    : "â€¢â€¢â€¢â€¢â€¢â€¢â€¢â€¢"
                                  : ""
                              }
                              className="bg-background font-mono tracking-wider select-none"
                              placeholder="â€¢â€¢â€¢â€¢â€¢â€¢â€¢â€¢"
                            />
                          </FormControl>
                          <FormDescription className="text-[11px]">
                            {t("channels_website_desc")}
                          </FormDescription>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                )}
              </AccordionContent>
            </AccordionItem>
            )}

          </Accordion>

          {/* â”€â”€ Voice Notes & Audio AI (WhatsApp & Telegram) â”€â”€ */}
          {(isWhatsappAllowed || isTelegramAllowed) && (
          <div className="bg-card border border-[#DCE7FF] rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-lg bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center shrink-0">
                  <Mic className="w-5 h-5 text-emerald-500" />
                </div>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="font-semibold text-base">
                      {lang === "ar" ? "Ø¯Ø¹Ù… Ø§Ù„Ø±Ø³Ø§Ø¦Ù„ Ø§Ù„ØµÙˆØªÙŠØ© (Voice Notes Support ðŸŽ™ï¸)" : "Voice Notes Support ðŸŽ™ï¸"}
                    </h3>
                    <Badge variant="outline" className="text-[11px] bg-emerald-500/10 text-emerald-600 border-emerald-500/20 font-mono">
                      OpenAI Whisper & TTS
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {lang === "ar"
                      ? "ØªØ­ÙˆÙŠÙ„ Ø§Ù„Ø±Ø³Ø§Ø¦Ù„ Ø§Ù„ØµÙˆØªÙŠØ© Ù„Ù„Ø¹Ù…Ù„Ø§Ø¡ Ø¹Ù„Ù‰ ÙˆØ§ØªØ³Ø§Ø¨ ÙˆØªÙ„ÙŠØ¬Ø±Ø§Ù… Ø¥Ù„Ù‰ Ù†ØµÙˆØµ ÙˆÙÙ‡Ù…Ù‡Ø§ Ø¨Ø§Ù„Ø°ÙƒØ§Ø¡ Ø§Ù„Ø§ØµØ·Ù†Ø§Ø¹ÙŠØŒ ÙˆØ§Ù„Ø±Ø¯ Ø¹Ù„ÙŠÙ‡Ù… ÙƒØªØ§Ø¨ÙŠØ§Ù‹ ÙˆØµÙˆØªÙŠØ§Ù‹."
                      : "Automatically transcribe incoming voice notes on WhatsApp & Telegram using Whisper, and reply via text & voice."}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">{lang === "ar" ? "Ø§Ù„Ø±Ø¯ Ø§Ù„ØµÙˆØªÙŠ:" : "Voice reply:"}</span>
                <Switch
                  checked={voiceReplyOn}
                  onCheckedChange={setVoiceReplyOn}
                  aria-label="Toggle Voice Reply"
                />
              </div>
            </div>

            <div className="rounded-lg bg-muted/40 border border-border/40 p-3.5 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-emerald-500" />
                  <span className="font-medium">{lang === "ar" ? "Ø§Ù„Ø§Ø³ØªÙ…Ø§Ø¹ ÙˆØ§Ù„ØªØ­ÙˆÙŠÙ„ (STT):" : "Speech-to-Text (STT):"}</span>
                  <span className="text-muted-foreground">{lang === "ar" ? "Ù…ÙØ¹Ù„ ØªÙ„Ù‚Ø§Ø¦ÙŠØ§Ù‹ (OpenAI Whisper + Gemini Fallback)" : "Always Active (Whisper + Fallback)"}</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className={`w-2 h-2 rounded-full ${voiceReplyOn ? "bg-emerald-500" : "bg-muted-foreground"}`} />
                  <span className="font-medium">{lang === "ar" ? "Ø§Ù„Ø±Ø¯ Ø§Ù„ØµÙˆØªÙŠ (TTS):" : "Voice Response (TTS):"}</span>
                  <span className="text-muted-foreground">
                    {voiceReplyOn
                      ? (lang === "ar" ? "Ù…ÙØ¹Ù„ (ÙŠØ±Ø³Ù„ Ø±Ø³Ø§Ù„Ø© ØµÙˆØªÙŠØ© + Ù†ØµÙŠØ©)" : "Enabled (Sends Voice + Text)")
                      : (lang === "ar" ? "Ù†Øµ ÙÙ‚Ø· (ÙƒØªØ§Ø¨Ø©)" : "Text Only")}
                  </span>
                </div>
              </div>

              {voiceReplyOn && (
                <div className="pt-2 border-t border-border/40 space-y-2 animate-in fade-in slide-in-from-top-1">
                  <label className="text-xs font-medium block">
                    {lang === "ar" ? "Ù†Ø¨Ø±Ø© ØµÙˆØª Ø§Ù„Ù…Ø³Ø§Ø¹Ø¯ Ø§Ù„Ø°ÙƒÙŠ (OpenAI TTS Voice):" : "AI Voice Model (OpenAI TTS Voice):"}
                  </label>
                  <FormField
                    control={form.control}
                    name="voiceReplyVoice"
                    render={({ field }) => (
                      <select
                        value={field.value || "alloy"}
                        onChange={field.onChange}
                        className="w-full sm:w-80 text-xs bg-background border border-border rounded-lg px-3 py-2 outline-none focus:ring-1 focus:ring-primary"
                      >
                        <option value="alloy">Alloy â€” {lang === "ar" ? "ØµÙˆØª Ù…ØªÙˆØ§Ø²Ù† ÙˆØ·Ø¨ÙŠØ¹ÙŠ (Ø§Ù„Ø§ÙØªØ±Ø§Ø¶ÙŠ)" : "Neutral and balanced (Default)"}</option>
                        <option value="echo">Echo â€” {lang === "ar" ? "ØµÙˆØª Ø°ÙƒÙˆØ±ÙŠ Ù‡Ø§Ø¯Ø¦ ÙˆÙˆØ§Ø¶Ø­" : "Calm and clear male voice"}</option>
                        <option value="fable">Fable â€” {lang === "ar" ? "ØµÙˆØª Ø¯ÙŠÙ†Ø§Ù…ÙŠÙƒÙŠ ÙˆÙ…Ø¹Ø¨Ø±" : "Expressive and warm"}</option>
                        <option value="onyx">Onyx â€” {lang === "ar" ? "ØµÙˆØª ÙˆÙ‚ÙˆØ± ÙˆØ±Ø³Ù…ÙŠ ÙˆØ§Ø«Ù‚" : "Deep and authoritative"}</option>
                        <option value="nova">Nova â€” {lang === "ar" ? "ØµÙˆØª Ø£Ù†Ø«ÙˆÙŠ Ø­ÙŠÙˆÙŠ ÙˆÙˆØ¯ÙˆØ¯" : "Energetic and friendly female voice"}</option>
                        <option value="shimmer">Shimmer â€” {lang === "ar" ? "ØµÙˆØª Ù†Ø§Ø¹Ù… ÙˆÙ…Ø±ÙŠØ­" : "Soft and gentle female voice"}</option>
                      </select>
                    )}
                  />
                </div>
              )}
            </div>
          </div>
          )}

          {/* â”€â”€ Floating Action Button â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */}
          {isWidgetAllowed && (
          <>
          <div className="rounded-xl border border-[#DCE7FF] bg-card px-4 py-4">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1 flex-1">
                <div className="flex items-center gap-2">
                  <Layers className="w-4 h-4 text-primary shrink-0" />
                  <span className="font-semibold text-sm">{t("channels_website_fab_toggle")}</span>
                </div>
                <p className="text-xs text-muted-foreground leading-relaxed pl-6">
                  {lang === "ar" ? "Ø¥Ø¶Ø§ÙØ© Ø²Ø± Ø¹Ø§Ø¦Ù… Ø¹Ù„Ù‰ Ù…ÙˆÙ‚Ø¹Ùƒ ÙŠÙØªØ­ Ø¬Ù…ÙŠØ¹ Ø£ÙŠÙ‚ÙˆÙ†Ø§Øª Ù‚Ù†ÙˆØ§Øª Ø§Ù„ØªÙˆØ§ØµÙ„ Ø§Ù„Ù†Ø´Ø·Ø©. ÙƒÙˆØ¯ Ø§Ù„ØªØ¶Ù…ÙŠÙ† ÙŠØªØ­Ø¯Ø« ØªÙ„Ù‚Ø§Ø¦ÙŠØ§Ù‹." : "Adds a floating button to your website that expands to show all active channel icons. The embed snippet in the Company tab updates automatically to include the FAB code."}
                </p>
              </div>
              <FormField
                control={form.control}
                name="fabEnabled"
                render={({ field }) => (
                  <FormItem className="flex-shrink-0 pt-0.5">
                    <FormControl>
                      <Switch
                        checked={!!field.value}
                        onCheckedChange={field.onChange}
                        aria-label="Enable Floating Action Button"
                      />
                    </FormControl>
                  </FormItem>
                )}
              />
            </div>

            <input type="hidden" {...form.register("fabPositionX", { valueAsNumber: true })} />
            <input type="hidden" {...form.register("fabPositionY", { valueAsNumber: true })} />

            {fabEnabled && (
              <div className="mt-5 space-y-3 border-t border-border/40 pt-5">
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <div>
                    <p className="text-sm font-semibold">{t("channels_website_fab_position")}</p>
                     <p className="mt-1 text-xs text-muted-foreground">
                       {t("channels_website_fab_hint")}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-8 text-xs"
                    onClick={() => {
                      form.setValue("fabPositionX", DEFAULT_FAB_POSITION.x, { shouldDirty: true });
                      form.setValue("fabPositionY", DEFAULT_FAB_POSITION.y, { shouldDirty: true });
                    }}
                  >
                    {t("btn_reset")}
                  </Button>
                </div>

                <div
                  ref={fabPreviewRef}
                  className="relative h-64 overflow-hidden rounded-xl border border-[#DCE7FF] bg-slate-100 shadow-inner dark:bg-slate-950"
                  aria-label="Website preview for positioning the floating action button"
                >
                  <div className="absolute inset-0 opacity-40 [background-image:linear-gradient(to_right,rgba(100,116,139,.18)_1px,transparent_1px),linear-gradient(to_bottom,rgba(100,116,139,.18)_1px,transparent_1px)] [background-size:28px_28px]" />
                  <div className="absolute inset-x-0 top-0 flex h-9 items-center gap-1.5 border-b border-[#DCE7FF] bg-white/75 px-3 dark:border-slate-700/70 dark:bg-slate-900/75">
                    <span className="h-2 w-2 rounded-full bg-red-400/80" />
                    <span className="h-2 w-2 rounded-full bg-amber-400/80" />
                    <span className="h-2 w-2 rounded-full bg-emerald-400/80" />
                    <span className="ml-2 h-2 w-24 rounded-full bg-slate-300/70 dark:bg-slate-700/70" />
                  </div>
                  <div className="absolute inset-x-8 top-20 space-y-3">
                    <div className="h-3 w-2/5 rounded-full bg-slate-300/70 dark:bg-slate-700/70" />
                    <div className="h-2 w-4/5 rounded-full bg-slate-200/80 dark:bg-slate-800/80" />
                    <div className="h-2 w-3/5 rounded-full bg-slate-200/80 dark:bg-slate-800/80" />
                  </div>
                  <button
                    type="button"
                    className={`absolute z-10 flex h-14 w-14 touch-none select-none items-center justify-center rounded-full border-0 bg-violet-600 shadow-[0_8px_24px_rgba(124,58,237,.45)] transition-shadow ${
                      draggingFab ? "cursor-grabbing shadow-[0_12px_30px_rgba(124,58,237,.65)]" : "cursor-grab"
                    }`}
                    style={{
                      left: previewLeft,
                      top: previewTop,
                      transform: "translate(-50%, -50%)",
                    }}
                    aria-label="Drag to choose the floating button position"
                    aria-roledescription="draggable button"
                    onPointerDown={(event) => {
                      event.preventDefault();
                      event.currentTarget.setPointerCapture(event.pointerId);
                      setDraggingFab(true);
                      updateFabPosition(event.clientX, event.clientY);
                    }}
                    onPointerMove={(event) => {
                      if (draggingFab) updateFabPosition(event.clientX, event.clientY);
                    }}
                    onPointerUp={(event) => {
                      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                        event.currentTarget.releasePointerCapture(event.pointerId);
                      }
                      setDraggingFab(false);
                    }}
                    onPointerCancel={() => setDraggingFab(false)}
                    onKeyDown={moveFabByKeyboard}
                  >
                    <svg xmlns="http://www.w3.org/2000/svg" width="27" height="27" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </button>
                   <div className="absolute bottom-3 left-3 rounded-md bg-background/80 px-2 py-1 text-[10px] text-muted-foreground backdrop-blur-sm">
                     {lang === "ar" ? "Ø§Ø³Ø­Ø¨ Ø§Ù„Ø²Ø± Ø¯Ø§Ø®Ù„ Ø§Ù„Ù…Ø¹Ø§ÙŠÙ†Ø© Ù„ØªØºÙŠÙŠØ± Ù…ÙˆØ¶Ø¹Ù‡" : "Drag vertically within the preview"}
                  </div>
                </div>
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                   <span>{lang === "ar" ? `Ø£ÙÙ‚ÙŠØ§Ù‹: 25 Ø¨ÙƒØ³Ù„ Ù…Ù† ${fabIsLeft ? "Ø§Ù„ÙŠØ³Ø§Ø±" : "Ø§Ù„ÙŠÙ…ÙŠÙ†"}` : `Horizontal: 25px from ${fabIsLeft ? "left" : "right"}`}</span>
                  <span>{lang === "ar" ? `Ø±Ø£Ø³ÙŠØ§Ù‹: ${fabPositionY}%` : `Vertical: ${fabPositionY}%`}</span>
                </div>
              </div>
            )}
          </div>

          {/* â”€â”€ WordPress Integration Notice (Visible when FAB is enabled) â”€â”€ */}
          {fabEnabled && (
            <div className="rounded-xl border border-blue-500/20 bg-blue-500/5 px-4 py-4 mt-4 animate-in fade-in slide-in-from-top-2">
              <div className="flex items-start gap-3">
                <div className="p-2 bg-blue-500/10 rounded-lg shrink-0">
                  <Code className="w-5 h-5 text-blue-500" />
                </div>
                <div>
                  <h4 className="font-semibold text-blue-600 dark:text-blue-400">
                    {lang === "ar" ? "ÙƒÙŠÙ Ø£Ø¶ÙŠÙ Ø§Ù„Ø£ÙŠÙ‚ÙˆÙ†Ø© Ø§Ù„Ø¹Ø§Ø¦Ù…Ø© Ø¥Ù„Ù‰ ÙˆÙˆØ±Ø¯Ø¨Ø±ÙŠØ³ØŸ" : "How to add the FAB to WordPress?"}
                  </h4>
                  <div className="mt-2 text-sm text-muted-foreground space-y-2">
                    {lang === "ar" ? (
                      <>
                        <p>Ø¨Ù…Ø§ Ø£Ù†Ùƒ Ù‚Ù…Øª Ø¨ØªÙØ¹ÙŠÙ„ Ø²Ø± Ø§Ù„Ù…Ø­Ø§Ø¯Ø«Ø© Ø§Ù„Ø¹Ø§Ø¦Ù…ØŒ Ø£ÙØ¶Ù„ ÙˆØ£Ø£Ù…Ù† Ø·Ø±ÙŠÙ‚Ø© Ù„Ø¥Ø¶Ø§ÙØªÙ‡ Ø¥Ù„Ù‰ Ù…ÙˆÙ‚Ø¹Ùƒ (ÙˆÙˆØ±Ø¯Ø¨Ø±ÙŠØ³) Ù‡ÙŠ ÙƒØ§Ù„ØªØ§Ù„ÙŠ:</p>
                        <ol className="list-decimal list-inside space-y-1 mt-1 text-xs">
                          <li>Ù‚Ù… Ø¨ØªÙ†ØµÙŠØ¨ ÙˆØªÙØ¹ÙŠÙ„ Ø¥Ø¶Ø§ÙØ© <strong>WPCode</strong> Ù…Ù† Ù„ÙˆØ­Ø© ØªØ­ÙƒÙ… ÙˆÙˆØ±Ø¯Ø¨Ø±ÙŠØ³ Ø§Ù„Ø®Ø§ØµØ© Ø¨Ùƒ.</li>
                          <li>Ø§Ø°Ù‡Ø¨ Ø¥Ù„Ù‰ <strong>Code Snippets</strong> Ø«Ù… <strong>Header & Footer</strong>.</li>
                          <li>Ø§Ù†Ø³Ø® <strong>ÙƒÙˆØ¯ Ø§Ù„ØªØ¶Ù…ÙŠÙ† (Embed Code)</strong> Ù…Ù† ØµÙØ­Ø© <a href="/client/company" className="text-blue-500 hover:underline">Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø´Ø±ÙƒØ© (Company Profile)</a>.</li>
                          <li>Ø§Ù„ØµÙ‚ Ø§Ù„ÙƒÙˆØ¯ ÙÙŠ ØµÙ†Ø¯ÙˆÙ‚ <strong>Footer (ØªØ°ÙŠÙŠÙ„ Ø§Ù„ØµÙØ­Ø©)</strong> ÙˆØ§Ø¶ØºØ· <strong>Ø­ÙØ¸</strong>.</li>
                        </ol>
                        <p className="text-xs mt-2 text-blue-500/80">
                          Ù‡Ø°Ù‡ Ø§Ù„Ø·Ø±ÙŠÙ‚Ø© ØªØ¶Ù…Ù† Ø£Ù† Ø§Ù„ÙƒÙˆØ¯ Ø¢Ù…Ù† ÙˆÙ„Ù† ÙŠÙÙ…Ø³Ø­ Ø¹Ù†Ø¯ ØªØ­Ø¯ÙŠØ« Ø§Ù„Ù‚Ø§Ù„Ø¨.
                        </p>
                      </>
                    ) : (
                      <>
                        <p>Since you have enabled the Floating Action Button, here is the best and safest way to add it to your WordPress site:</p>
                        <ol className="list-decimal list-inside space-y-1 mt-1 text-xs">
                          <li>Install and activate the <strong>WPCode</strong> plugin from your WordPress admin dashboard.</li>
                          <li>Go to <strong>Code Snippets</strong> &gt; <strong>Header & Footer</strong>.</li>
                          <li>Copy your <strong>Embed Code</strong> from the <a href="/client/company" className="text-blue-500 hover:underline">Company Profile</a> page.</li>
                          <li>Paste the code into the <strong>Footer</strong> box and click <strong>Save</strong>.</li>
                        </ol>
                        <p className="text-xs mt-2 text-blue-500/80">
                          This method ensures the code is safe and won't be deleted when updating your theme.
                        </p>
                      </>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
          </>
          )}

          {/* â”€â”€ Sticky Save â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */}
          {hasAnyAllowedChannel && (
          <div className="flex justify-end pt-2 sticky bottom-6 z-10">
            <div className="bg-background/80 backdrop-blur-md p-2 rounded-full border border-border shadow-lg inline-block">
              <Button
                type="submit"
                size="lg"
                className="px-8 rounded-full shadow-[0_0_15px_rgba(var(--primary),0.3)]"
                disabled={isSaving}
              >
                {isSaving ? (
                  <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> {t("btn_saving")}</>
                ) : (
                  <><Check className="w-4 h-4 mr-2" /> {lang === "ar" ? "Ø­ÙØ¸ Ø§Ù„Ù‚Ù†ÙˆØ§Øª" : "Save Channels"}</>
                )}
              </Button>
            </div>
          </div>
          )}

        </form>
      </Form>

      {/* â”€â”€ Info row â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */}
      <div className="rounded-lg border border-border/40 bg-muted/20 p-4 space-y-2">
        <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide flex items-center gap-2">
          <Send className="w-3.5 h-3.5" /> {lang === "ar" ? "Ø­Ø§Ù„Ø© Ø§Ù„Ù‚Ù†ÙˆØ§Øª" : "Channel status"}
        </p>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center text-xs">
          {[
            { channel: "telegram" as const, label: lang === "ar" ? "ØªÙ„ÙŠØ¬Ø±Ø§Ù…" : "Telegram",  enabled: telegramOn,  configured: telegramConfigured,  color: "sky" },
            { channel: "whatsapp" as const, label: lang === "ar" ? "ÙˆØ§ØªØ³Ø§Ø¨" : "WhatsApp",  enabled: whatsappOn,   configured: whatsappConfigured,   color: "green" },
            { channel: "messenger" as const, label: lang === "ar" ? "Ù…Ø§Ø³Ù†Ø¬Ø±" : "Messenger", enabled: messengerOn,  configured: messengerConfigured,  color: "blue" },
            { channel: "widget" as const,    label: lang === "ar" ? "Ø§Ù„ÙˆÙŠØ¯Ø¬Øª" : "Widget",    enabled: widgetOn,    configured: widgetConfigured,    color: "violet" },
          ].map(({ channel, label, enabled, configured, color }) => {
            const status = getChannelStatus(enabled, configured);
            const connected = status === "connected";
            const notConnected = status === "not-connected";

            return (
            <div
              key={label}
              className={`rounded-lg border p-2.5 space-y-1 transition-colors ${
                connected
                  ? `border-${color}-500/40 bg-${color}-500/5`
                  : notConnected
                    ? "border-border/40 bg-transparent"
                    : "border-border/40 bg-background"
              }`}
            >
              <div className="flex justify-center"><ChannelIcon channel={channel} size={20} /></div>
              <div className="font-medium">{label}</div>
              <div className={`text-[10px] ${
                connected ? `text-${color}-500` : "text-muted-foreground"
              }`}>
                {connected
                  ? (lang === "ar" ? "Ù…ØªØµÙ„" : "Connected")
                  : notConnected
                    ? (lang === "ar" ? "ØºÙŠØ± Ù…ØªØµÙ„" : "Not connected")
                    : (lang === "ar" ? "ØºÙŠØ± Ù…ÙÙ‡ÙŠØ£" : "Not configured")}
              </div>
            </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
