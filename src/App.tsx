import React, { useState, useRef } from "react";
import AIChatInput from "./AIChatInput";
import {
  DeskBuilderViewer,
  type GenerationUiStatus,
} from "./DeskBuilderViewer";
import { Sidebar } from "./Sidebar";
import { RightPartsWidget } from "./RightPartsWidget";
import { DESK_BUILD_STEPS } from "./deskData";
import { ChatSession, ChatMessage, Scene, SceneStep } from "./types";
import { getBuildScene, sceneStepToBuildStep } from "./builds";
import {
  streamGenerateScene,
  isStreamingGenerationEnabled,
} from "./generate";
import type { ThreeDeskViewer } from "./three-scene";
import { Sparkles, Bot, User, Box } from "lucide-react";

export default function App() {
  const [sessions, setSessions] = useState<ChatSession[]>([
    {
      id: "session-1",
      title: "Executive Oak Desk",
      preview: "Hey I want to build a desk",
      timestamp: "Today",
      has3DViewer: true,
      currentStep: 1,
      messages: [
        {
          id: "m-user-1",
          sender: "user",
          text: "Hey I want to build a desk",
          timestamp: "Just now",
        },
        {
          id: "m-bot-1",
          sender: "assistant",
          text: "Here is your step-by-step 3D assembly manual for the Modern Solid Oak Desk (1200 × 700 × 750 mm). The parts required for your current step are displayed in the Parts Callout widget on the right. You can click & drag to rotate 360°, scroll/pinch to zoom, and flip through each step like a Lego manual.",
          timestamp: "Just now",
          hasBuildDemo: true,
        },
      ],
    },
  ]);

  const [activeSessionId, setActiveSessionId] = useState<string | null>("session-1");
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true);
  const [rightWidgetOpen, setRightWidgetOpen] = useState<boolean>(true);
  const [currentStep, setCurrentStep] = useState<number>(1);
  const [highlightedPartName, setHighlightedPartName] = useState<string | null>(null);

  // Streaming generation state (active when VITE_ENABLE_STREAMING_GENERATION=true)
  const viewerRef = useRef<ThreeDeskViewer | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const streamingStepsRef = useRef<SceneStep[]>([]);
  const pendingViewerStepsRef = useRef<SceneStep[]>([]);
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [generationStatus, setGenerationStatus] =
    useState<GenerationUiStatus>("idle");
  const [generationStepCount, setGenerationStepCount] = useState<number>(0);
  const [generationError, setGenerationError] = useState<string | null>(null);
  const [streamedSteps, setStreamedSteps] = useState<SceneStep[]>([]);
  const [skipLoadSceneName, setSkipLoadSceneName] = useState<string | null>(
    null
  );
  const [generatedScenes, setGeneratedScenes] = useState<Record<string, Scene>>({});

  const activeSession = sessions.find((s) => s.id === activeSessionId) || null;
  const activeGeneratedScene = activeSessionId ? generatedScenes[activeSessionId] : null;
  const activeScene = activeGeneratedScene || getBuildScene(activeSession?.title || "desk");

  const activeStepData =
    isGenerating && streamedSteps.length > 0 && streamedSteps[currentStep - 1]
      ? sceneStepToBuildStep(streamedSteps[currentStep - 1])
      : activeScene && activeScene.steps[currentStep - 1]
      ? sceneStepToBuildStep(activeScene.steps[currentStep - 1])
      : isGenerating && streamedSteps.length === 0
      ? {
          stepNumber: 1,
          title: "Waiting for first build step...",
          subtitle: "Streaming",
          description: "Generating validated 3D assembly instructions...",
          parts: [],
        }
      : DESK_BUILD_STEPS[currentStep - 1] || DESK_BUILD_STEPS[0];

  const handleSelectSession = (id: string) => {
    setActiveSessionId(id);
    setSkipLoadSceneName(null);
    const s = sessions.find((item) => item.id === id);
    if (s && s.currentStep) {
      setCurrentStep(s.currentStep);
    }
  };

  const handleNewChat = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    pendingViewerStepsRef.current = [];
    streamingStepsRef.current = [];
    setActiveSessionId(null);
    setCurrentStep(1);
    setIsGenerating(false);
    setGenerationStatus("idle");
    setGenerationError(null);
    setGenerationStepCount(0);
    setStreamedSteps([]);
    setSkipLoadSceneName(null);
  };

  const handleDeleteSession = (id: string) => {
    setSessions((prev) => prev.filter((s) => s.id !== id));
    if (activeSessionId === id) {
      setActiveSessionId(null);
    }
  };

  const handleCancelGeneration = () => {
    abortControllerRef.current?.abort();
  };

  const handleViewerReady = (viewer: ThreeDeskViewer) => {
    if (pendingViewerStepsRef.current.length > 0) {
      const queued = [...pendingViewerStepsRef.current];
      pendingViewerStepsRef.current = [];
      for (const step of queued) {
        viewer.appendStep(step);
      }
    }
  };

  const handleSendMessage = (text: string) => {
    const userMsg: ChatMessage = {
      id: "msg-" + Date.now(),
      sender: "user",
      text,
      timestamp: "Just now",
    };

    if (isStreamingGenerationEnabled()) {
      const sessionId = activeSessionId || "session-" + Date.now();
      const sessionTitle = text.slice(0, 40) || "Generated 3D Build";
      const statusMsgId = "bot-" + Date.now();
      const sceneName = "generated-" + Date.now();

      const emptyScene: Scene = {
        schemaVersion: 1,
        name: sceneName,
        title: sessionTitle,
        description: `Streaming 3D generation for: "${text}"`,
        steps: [],
      };

      const controller = new AbortController();
      abortControllerRef.current = controller;

      const updateAssistantMessage = (
        msgText: string,
        hasBuildDemo: boolean = true
      ) => {
        setSessions((prev) =>
          prev.map((s) => {
            if (s.id !== sessionId) return s;
            const hasStatusMsg = s.messages.some((m) => m.id === statusMsgId);
            if (hasStatusMsg) {
              return {
                ...s,
                messages: s.messages.map((m) =>
                  m.id === statusMsgId
                    ? { ...m, text: msgText, hasBuildDemo }
                    : m
                ),
              };
            }
            const botMsg: ChatMessage = {
              id: statusMsgId,
              sender: "assistant",
              text: msgText,
              timestamp: "Just now",
              hasBuildDemo,
            };
            return {
              ...s,
              messages: [...s.messages, botMsg],
            };
          })
        );
      };

      const mountStreamingMessage = () => {
        const streamingBotMsg: ChatMessage = {
          id: statusMsgId,
          sender: "assistant",
          text: `Generating 3D assembly instructions for "${text}"...`,
          timestamp: "Just now",
          hasBuildDemo: true,
        };

        if (!activeSessionId) {
          const newSession: ChatSession = {
            id: sessionId,
            title: sessionTitle,
            preview: text,
            timestamp: "Just now",
            has3DViewer: true,
            currentStep: 1,
            messages: [userMsg, streamingBotMsg],
          };
          setSessions((prev) => [newSession, ...prev]);
          setActiveSessionId(sessionId);
        } else {
          setSessions((prev) =>
            prev.map((s) =>
              s.id === sessionId
                ? {
                    ...s,
                    has3DViewer: true,
                    messages: [
                      ...s.messages.map((m) =>
                        m.hasBuildDemo ? { ...m, hasBuildDemo: false } : m
                      ),
                      userMsg,
                      streamingBotMsg,
                    ],
                  }
                : s
            )
          );
        }
      };

      const startedFromNewChat = !activeSessionId;
      if (startedFromNewChat) {
        setGeneratedScenes((prev) => ({ ...prev, [sessionId]: emptyScene }));
      }

      mountStreamingMessage();

      setIsGenerating(true);
      setGenerationStatus("streaming");
      setGenerationError(null);
      setGenerationStepCount(0);
      setSkipLoadSceneName(null);
      streamingStepsRef.current = [];
      pendingViewerStepsRef.current = [];
      setStreamedSteps([]);

      void streamGenerateScene(text, {
        signal: controller.signal,
        viewer: {
          appendStep: (step, animateTransition) => {
            if (viewerRef.current) {
              return viewerRef.current.appendStep(step, animateTransition);
            }
            pendingViewerStepsRef.current.push(step);
            return undefined;
          },
          loadScene: (s) => {
            viewerRef.current?.loadScene(s);
          },
          setStep: (stepNum, animate) => {
            viewerRef.current?.setStep(stepNum, animate);
          },
        },
        onOpen: () => {
          // Only reset when replacing an existing fixed scene (e.g. default desk);
          // new-chat sessions already start empty.
          if (!startedFromNewChat && viewerRef.current) {
            viewerRef.current.loadScene(emptyScene);
          }
          setSkipLoadSceneName(sceneName);
          setGeneratedScenes((prev) => ({ ...prev, [sessionId]: emptyScene }));
        },
        onStep: (step, count) => {
          const existingIdx = streamingStepsRef.current.findIndex(
            (s) => s.stepNumber === step.stepNumber
          );
          const nextSteps =
            existingIdx >= 0
              ? streamingStepsRef.current.map((s, idx) =>
                  idx === existingIdx ? step : s
                )
              : [...streamingStepsRef.current, step];
          streamingStepsRef.current = nextSteps;
          setGenerationStepCount(count);
          setStreamedSteps(nextSteps);
          setCurrentStep(step.stepNumber);
        },
        onDone: ({ stepCount, steps }) => {
          abortControllerRef.current = null;
          setIsGenerating(false);
          setGenerationStatus("complete");
          setSkipLoadSceneName(sceneName);
          setGeneratedScenes((prev) => ({
            ...prev,
            [sessionId]: { ...emptyScene, steps: [...steps] },
          }));
          updateAssistantMessage(
            `Successfully generated 3D assembly instructions for "${text}" (${stepCount} steps completed).`
          );
        },
        onCancel: ({ stepCount, steps }) => {
          abortControllerRef.current = null;
          setIsGenerating(false);
          setGenerationStatus("cancelled");
          if (steps.length > 0) {
            setSkipLoadSceneName(sceneName);
            setGeneratedScenes((prev) => ({
              ...prev,
              [sessionId]: { ...emptyScene, steps: [...steps] },
            }));
          }
          updateAssistantMessage(
            `Generation cancelled (${stepCount} ${
              stepCount === 1 ? "step" : "steps"
            } rendered and preserved).`
          );
        },
        onError: ({ message, steps }) => {
          abortControllerRef.current = null;
          setIsGenerating(false);
          setGenerationStatus("error");
          setGenerationError(message);
          if (steps.length > 0) {
            setSkipLoadSceneName(sceneName);
            setGeneratedScenes((prev) => ({
              ...prev,
              [sessionId]: { ...emptyScene, steps: [...steps] },
            }));
          }
          updateAssistantMessage(`Generation error: ${message}`);
        },
      });
    } else {
      // Feature flag OFF (default): keep existing keyword routing / build name lookup and desk fallback
      const scene = getBuildScene(text);

      if (!activeSessionId) {
        // Create new session
        const newSessionId = "session-" + Date.now();
        const newSessionTitle = scene.title || "Modern Solid Oak Desk";

        const newSession: ChatSession = {
          id: newSessionId,
          title: newSessionTitle,
          preview: text,
          timestamp: "Just now",
          has3DViewer: true,
          currentStep: 1,
          messages: [userMsg],
        };

        setSessions((prev) => [newSession, ...prev]);
        setActiveSessionId(newSessionId);

        setTimeout(() => {
          const botMsg: ChatMessage = {
            id: "bot-" + Date.now(),
            sender: "assistant",
            text: `Here is your step-by-step 3D assembly manual for the ${newSessionTitle}. The parts required for your current step are displayed in the Parts Callout widget on the right. You can rotate, zoom, and inspect every component in 3D.`,
            timestamp: "Just now",
            hasBuildDemo: true,
          };

          setSessions((prev) =>
            prev.map((s) =>
              s.id === newSessionId
                ? { ...s, messages: [...s.messages, botMsg] }
                : s
            )
          );
        }, 350);
      } else {
        // Append to active session
        setSessions((prev) =>
          prev.map((s) =>
            s.id === activeSessionId
              ? { ...s, messages: [...s.messages, userMsg] }
              : s
          )
        );

        setTimeout(() => {
          const botMsg: ChatMessage = {
            id: "bot-" + Date.now(),
            sender: "assistant",
            text: `Updated 3D instruction manual for the ${scene.title || "Modern Solid Oak Desk"}. You can navigate the steps and inspect parts on the right.`,
            timestamp: "Just now",
            hasBuildDemo: true,
          };

          setSessions((prev) =>
            prev.map((s) =>
              s.id === activeSessionId
                ? {
                    ...s,
                    has3DViewer: true,
                    messages: [...s.messages, botMsg],
                  }
                : s
            )
          );
        }, 350);
      }
    }
  };

  const handleTriggerDemo = () => {
    handleSendMessage("desk");
  };

  const hasMessages = activeSession && activeSession.messages.length > 0;
  const showRightWidget = hasMessages && activeSession?.has3DViewer;
  const rightWidgetTotalSteps =
    isGenerating && streamedSteps.length > 0
      ? streamedSteps.length
      : activeScene
      ? activeScene.steps.length
      : DESK_BUILD_STEPS.length;

  return (
    <div className="min-h-screen w-full bg-black text-white flex overflow-x-hidden">
      {/* 1. LEFT SIDEBAR: Keeps track of chats so far */}
      <Sidebar
        sessions={sessions}
        activeSessionId={activeSessionId}
        onSelectSession={handleSelectSession}
        onNewChat={handleNewChat}
        onDeleteSession={handleDeleteSession}
        isOpen={sidebarOpen}
        onToggle={() => setSidebarOpen((prev) => !prev)}
      />

      {/* 2. CENTER MAIN WORKSPACE */}
      <main
        className={`flex-1 min-h-screen flex flex-col justify-between p-4 md:p-6 transition-all duration-300 ${
          sidebarOpen ? "md:ml-72" : "ml-0"
        } ${showRightWidget && rightWidgetOpen ? "md:mr-80 lg:mr-88" : "mr-0"}`}
      >
        {!hasMessages ? (
          /* Pristine Landing View when starting a new chat */
          <div className="flex-1 flex flex-col items-center justify-center w-full max-w-4xl mx-auto py-12">
            <div className="flex items-center gap-2 mb-6 text-gray-500 font-mono text-xs uppercase tracking-widest">
              <Box size={16} className="text-amber-500" />
              <span>Builders Archive · 3D Model Generator</span>
            </div>

            <AIChatInput onSendMessage={handleSendMessage} />

            <div className="mt-4 flex items-center justify-center">
              <button
                onClick={handleTriggerDemo}
                className="group flex items-center gap-2 px-4 py-2 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-xs text-gray-400 hover:text-white transition shadow-lg"
              >
                <Sparkles size={14} className="text-amber-400 group-hover:scale-110 transition" />
                <span>
                  Try demo: <strong className="text-white font-medium">"Hey I want to build a desk"</strong>
                </span>
              </button>
            </div>
          </div>
        ) : (
          /* Active Conversation with 3D Desk Model */
          <div className="flex-1 w-full max-w-4xl mx-auto flex flex-col justify-between pb-4">
            {/* Header */}
            <div className="flex items-center justify-between py-2.5 border-b border-white/10 mb-5">
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse" />
                <span className="font-semibold text-sm tracking-wide text-white">
                  {activeSession.title}
                </span>
              </div>
              <button
                onClick={handleNewChat}
                className="text-xs text-gray-500 hover:text-gray-300 font-mono transition"
              >
                + Start New Chat
              </button>
            </div>

            {/* Messages list */}
            <div className="space-y-6 flex-1 mb-8">
              {activeSession.messages.map((msg) => (
                <div
                  key={msg.id}
                  className={`flex gap-3.5 ${
                    msg.sender === "user" ? "justify-end" : "justify-start"
                  }`}
                >
                  {msg.sender === "assistant" && (
                    <div className="w-8 h-8 rounded-full bg-amber-500/20 border border-amber-500/30 flex items-center justify-center text-amber-400 flex-shrink-0 mt-1">
                      <Bot size={18} />
                    </div>
                  )}

                  <div
                    className={`max-w-3xl ${
                      msg.sender === "user"
                        ? "bg-white text-black font-medium rounded-2xl rounded-tr-sm px-4 py-3 text-sm shadow-md"
                        : "space-y-4 w-full"
                    }`}
                  >
                    {msg.sender === "assistant" && (
                      <div className="bg-[#18191c] border border-white/10 rounded-2xl rounded-tl-sm p-4 text-sm text-gray-200 shadow-md">
                        {msg.text}
                      </div>
                    )}

                    {msg.sender === "user" && msg.text}

                    {/* 3D Lego Instruction Manual Viewer (Parts callout moved to right widget) */}
                    {msg.hasBuildDemo && (
                      <div className="w-full mt-2">
                        <DeskBuilderViewer
                          scene={activeScene}
                          streamedSteps={isGenerating ? streamedSteps : undefined}
                          skipLoadSceneName={skipLoadSceneName}
                          currentStep={currentStep}
                          onStepChange={(s) => setCurrentStep(s)}
                          showEmbeddedPartsCard={!rightWidgetOpen}
                          highlightedPartName={highlightedPartName}
                          onPartSelected={(name) => setHighlightedPartName(name)}
                          viewerRef={viewerRef}
                          onViewerReady={handleViewerReady}
                          isGenerating={isGenerating}
                          generationStatus={generationStatus}
                          generationStepCount={generationStepCount}
                          generationError={generationError}
                          onCancelGeneration={handleCancelGeneration}
                        />
                      </div>
                    )}
                  </div>

                  {msg.sender === "user" && (
                    <div className="w-8 h-8 rounded-full bg-white/20 border border-white/30 flex items-center justify-center text-white flex-shrink-0 mt-1">
                      <User size={18} />
                    </div>
                  )}
                </div>
              ))}
            </div>

            {/* Pinned Input at Bottom */}
            <div className="w-full sticky bottom-0 pt-2 bg-gradient-to-t from-black via-black/90 to-transparent">
              <AIChatInput onSendMessage={handleSendMessage} />
            </div>
          </div>
        )}
      </main>

      {/* 3. RIGHT PARTS CALLOUT WIDGET: Appears when a message has been sent */}
      {showRightWidget && (
        <RightPartsWidget
          step={activeStepData}
          currentStep={currentStep}
          totalSteps={rightWidgetTotalSteps}
          isOpen={rightWidgetOpen}
          onToggle={() => setRightWidgetOpen((prev) => !prev)}
          onStepSelect={(step) => setCurrentStep(step)}
          onPartHighlight={(name) => setHighlightedPartName(name)}
          highlightedPartName={highlightedPartName}
        />
      )}
    </div>
  );
}
