import { CheckCircle, Loader2 } from 'lucide-react'

export type LoadingStep = 'discover' | 'scrape' | 'analyze'

interface LoadingPhaseProps {
  businessName: string
  currentStep: LoadingStep
  completedSteps: LoadingStep[]
  onCancel: () => void
}

const STEPS = [
  {
    id: 'discover',
    label: 'Finding competitors',
    sublabel: 'Searching local businesses in your area',
  },
  {
    id: 'scrape',
    label: 'Collecting Instagram data',
    sublabel: 'This usually takes 30–60 seconds',
  },
  {
    id: 'analyze',
    label: 'Scoring and recommendations',
    sublabel: 'Comparing against benchmarks',
  },
] as const

export default function LoadingPhase({ businessName, currentStep, completedSteps, onCancel }: LoadingPhaseProps) {
  return (
    <div className="min-h-screen flex items-center justify-center bg-stone-50">
      <div className="bg-white rounded-2xl shadow-md p-8 w-full max-w-md">
        <h2 className="text-lg font-semibold text-gray-900 mb-2">Analyzing your business...</h2>
        <p className="text-sm text-gray-500 mb-8">{businessName}</p>

        <div>
          {STEPS.map((step, i) => {
            const isCompleted = completedSteps.includes(step.id)
            const isActive = currentStep === step.id && !isCompleted

            return (
              <div
                key={step.id}
                className={`flex items-start gap-4 py-3 ${i > 0 ? 'border-t border-gray-50' : ''}`}
              >
                {isCompleted ? (
                  <CheckCircle className="text-green-500 w-5 h-5 mt-0.5" />
                ) : isActive ? (
                  <Loader2 className="text-blue-600 w-5 h-5 mt-0.5 animate-spin" />
                ) : (
                  <div className="w-5 h-5 mt-0.5 rounded-full border-2 border-gray-200" />
                )}
                <div>
                  <div
                    className={`text-sm font-medium ${
                      isActive || isCompleted ? 'text-gray-900' : 'text-gray-400'
                    }`}
                  >
                    {step.label}
                  </div>
                  <div className="text-xs text-gray-400 mt-0.5">{step.sublabel}</div>
                </div>
              </div>
            )
          })}
        </div>

        <p onClick={onCancel} className="mt-6 text-center text-sm text-blue-600 cursor-pointer hover:underline">
          Cancel
        </p>
      </div>
    </div>
  )
}
